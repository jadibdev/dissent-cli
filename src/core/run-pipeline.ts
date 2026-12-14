import crypto from "node:crypto";
import { formatLedger, type Evidence, type Ledger, type Adjudication } from "dissent";
import { loadDiff, resolveGitRoot } from "./context-loader.js";
import {
  parseCheckEnvEntries,
  resolveContainedCheckCwd,
  type CheckRunResult,
} from "./check-runner.js";
import { normalizeCheckSpecs } from "./auto-check.js";
import { createIsolatedWorktree, type WorktreeSession } from "./worktree.js";
import { createCheckEvidence } from "./evidence-loader.js";
import {
  computeStatusAndExitCode,
  EXIT_CODES,
  type CliStatus,
  type ExitCode,
} from "./exit-codes.js";
import {
  buildCheckBaseEnv,
  createPipelineRuntime,
  emitJsonEnvelope,
  toCheckSummaryEntries,
  writeAtomicUtf8,
  type AdjudicateOptions,
  type AskOptions,
  type CliEnvelope,
  type CommonHandlerDeps,
  type HandlerResult,
  type PipelineMode,
  type PipelinePolicy,
  type PipelineRuntime,
  type ReviewOptions,
} from "./pipeline/types.js";
import { buildErrorEnvelope } from "./errors.js";
import { resolvePolicy } from "./pipeline/policy.js";
import { resolveInput } from "./pipeline/input.js";
import { resolveSchemaPresetForAdjudication, resolveSchemaPreset } from "./pipeline/schema.js";
import { resolveRoutes } from "./pipeline/routes.js";
import { preflightBudget } from "./pipeline/budget.js";
import { buildPrompt } from "./pipeline/prompt.js";
import { dispatch, executeNamedChecks, handleInterruptedDispatch } from "./pipeline/dispatch.js";
import { analyze } from "./pipeline/analyze.js";
import { runAdjudicationStage } from "./pipeline/adjudicate.js";
import { formatChecksSection, serialize } from "./pipeline/serialize.js";
import {
  computePoolBudgets,
  fetchGatewayCatalogCached,
  type GatewayCatalogEntry,
  type ModelPricingEntry,
  type PoolBudgets,
} from "./pricing.js";

export type {
  CommonHandlerDeps,
  ReviewOptions,
  AskOptions,
  AdjudicateOptions,
  GateEnvelopeResult,
  CliEnvelope,
  HandlerResult,
  PipelineMode,
  PipelineRuntime,
  StageResult,
  PipelinePolicy,
  ResolvedInputState,
  SchemaPresetState,
  RoutesState,
  BudgetState,
  PromptState,
  DispatchState,
  AnalyzeState,
  AdjudicateStageState,
} from "./pipeline/types.js";

export {
  createPipelineRuntime,
  resolvePolicy,
  resolveInput,
  resolveSchemaPresetForAdjudication,
  resolveSchemaPreset,
  resolveRoutes,
  preflightBudget,
  buildPrompt,
  dispatch,
  analyze,
  runAdjudicationStage,
  serialize,
};

async function executePipelineStages(
  mode: PipelineMode,
  options: ReviewOptions | AskOptions | AdjudicateOptions,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
): Promise<HandlerResult> {
  const deps = runtime.deps;
  let inputRes: Awaited<ReturnType<typeof resolveInput>>;
  let schemaRes: ReturnType<typeof resolveSchemaPreset>;
  let routesRes: ReturnType<typeof resolveRoutes>;
  let prefetchedMetadata:
    | {
        livePricing?: Record<string, ModelPricingEntry> | undefined;
        liveCatalog?: Record<string, GatewayCatalogEntry> | undefined;
        metadataAttempted: boolean;
      }
    | undefined;

  if (mode === "adjudicate") {
    inputRes = await resolveInput(mode, options, policy, runtime);
    if (!inputRes.ok) return inputRes.failure;
    const adjInput = inputRes.value;
    if (adjInput.kind !== "adjudicate") {
      throw new Error("Expected adjudicate input state in adjudicate mode.");
    }
    schemaRes = resolveSchemaPresetForAdjudication(
      {
        isEnvelope: adjInput.isEnvelope,
        envelopePreset: adjInput.envelopePreset,
        hadExplicitNullGate: adjInput.hadExplicitNullGate,
        presetFlag: adjInput.adjudicateOpts.preset,
      },
      runtime,
    );
    if (!schemaRes.ok) return schemaRes.failure;

    routesRes = resolveRoutes(mode, options, runtime);
    if (!routesRes.ok) return routesRes.failure;
  } else {
    schemaRes = resolveSchemaPreset(mode, options as ReviewOptions | AskOptions, policy, runtime);
    if (!schemaRes.ok) return schemaRes.failure;

    routesRes = resolveRoutes(mode, options, runtime);
    if (!routesRes.ok) return routesRes.failure;

    const activeRoutes =
      routesRes.value.effectiveRoutes.length > 0
        ? routesRes.value.effectiveRoutes
        : routesRes.value.parsedRoutes;
    const hasGatewayRoutes = activeRoutes.some((r) => r.scheme === "gateway");
    const gwKey =
      (deps.env ?? process.env)["AI_GATEWAY_API_KEY"] ?? process.env["AI_GATEWAY_API_KEY"];
    const hasTestMocks = Boolean(deps.customCorroborate || deps.modelResolverDeps?.customLoader);
    const shouldFetchMetadata =
      Boolean(deps.fetchGatewayMetadata) ||
      policy.fetchPricing ||
      (!policy.dryRun && !hasTestMocks && hasGatewayRoutes && Boolean(gwKey));

    if (shouldFetchMetadata) {
      const pipelineSignal = (options as { signal?: AbortSignal }).signal;
      try {
        const fetched = await fetchGatewayCatalogCached(gwKey, {
          ...(deps.fetchGatewayMetadata ? { fetchMetadata: deps.fetchGatewayMetadata } : {}),
          signal: pipelineSignal,
        });
        prefetchedMetadata = {
          livePricing: fetched.pricing,
          liveCatalog: fetched.catalog,
          metadataAttempted: true,
        };
      } catch (err) {
        if (pipelineSignal?.aborted) {
          const interrupted = handleInterruptedDispatch(
            pipelineSignal,
            new Map(),
            undefined,
            schemaRes.value,
            routesRes.value,
            policy,
            runtime,
          );
          if (!interrupted.ok) return interrupted.failure;
        }
        prefetchedMetadata = { metadataAttempted: true };
        if (policy.fetchPricing && !policy.quiet) {
          runtime.writeErr(
            `[pricing] Warning: Failed to fetch live gateway pricing/metadata (${err instanceof Error ? err.message : String(err)}); falling back to offline pricing table.\n`,
          );
        }
      }
      if (pipelineSignal?.aborted) {
        const interrupted = handleInterruptedDispatch(
          pipelineSignal,
          new Map(),
          undefined,
          schemaRes.value,
          routesRes.value,
          policy,
          runtime,
        );
        if (!interrupted.ok) return interrupted.failure;
      }
    }

    const instructionsBytes = schemaRes.value.resolvedPreset?.instructions
      ? Buffer.byteLength(schemaRes.value.resolvedPreset.instructions, "utf8")
      : 0;
    const poolBudgets: PoolBudgets = computePoolBudgets({
      routes: routesRes.value.effectiveRoutes,
      instructionsBytes,
      normalizedSchemaBytes: schemaRes.value.normalizedSchemaBytes,
      maxOutputTokens: policy.maxOutputTokens,
      livePricing: prefetchedMetadata?.liveCatalog ?? prefetchedMetadata?.livePricing,
    });

    inputRes = await resolveInput(mode, options, policy, runtime, poolBudgets);
    if (!inputRes.ok) return inputRes.failure;
  }

  const promptState = buildPrompt(inputRes.value, schemaRes.value);

  const budgetRes = await preflightBudget(
    inputRes.value,
    schemaRes.value,
    routesRes.value,
    promptState,
    policy,
    runtime,
    prefetchedMetadata,
  );
  if (!budgetRes.ok) return budgetRes.failure;
  if (budgetRes.value.shortCircuit) return budgetRes.value.shortCircuit;

  const dispatchRes = await dispatch(
    inputRes.value,
    schemaRes.value,
    routesRes.value,
    promptState,
    policy,
    runtime,
  );
  if (!dispatchRes.ok) return dispatchRes.failure;

  const strictAuthorMatch =
    inputRes.value.kind === "review" ? inputRes.value.reviewOpts.strictAuthorMatch : undefined;
  const analyzeRes = analyze(
    mode,
    dispatchRes.value.ledger,
    schemaRes.value,
    routesRes.value,
    {
      strictAuthorMatch,
      gateQuorum: policy.gateQuorum,
      maxOutputTokens: policy.maxOutputTokens,
      quiet: policy.quiet,
    },
    runtime,
  );
  if (!analyzeRes.ok) return analyzeRes.failure;

  const adjRes = await runAdjudicationStage(
    dispatchRes.value.ledger,
    dispatchRes.value.evidenceList,
    policy.escalateOnReview,
    runtime,
  );
  if (!adjRes.ok) return adjRes.failure;

  return serialize(
    inputRes.value,
    schemaRes.value,
    analyzeRes.value,
    dispatchRes.value,
    adjRes.value,
    policy,
    runtime,
    budgetRes.value,
    routesRes.value,
  );
}

export async function runPipeline(
  mode: PipelineMode,
  options: ReviewOptions | AskOptions | AdjudicateOptions,
  deps: CommonHandlerDeps = {},
): Promise<HandlerResult> {
  const runtime = createPipelineRuntime(deps, { gating: mode !== "ask" });
  const policyRes = resolvePolicy(mode, options, runtime);
  if (!policyRes.ok) return policyRes.failure;
  const policy = policyRes.value;

  const bufferedOut: string[] = [];
  const rawWriteOut = runtime.writeOut;
  if (policy.output) {
    runtime.writeOut = (msg: string) => {
      bufferedOut.push(msg);
    };
  }

  const result = await executePipelineStages(mode, options, policy, runtime);

  if (policy.output && bufferedOut.length > 0) {
    const content = bufferedOut.join("");
    try {
      writeAtomicUtf8(policy.output, content);
      if (!policy.quiet) {
        runtime.writeErr(
          `[output] Wrote ${Buffer.byteLength(content, "utf8")} bytes (UTF-8) to ${policy.output}\n`,
        );
      }
    } catch (err) {
      const errMsg = `Failed to write --output file '${policy.output}': ${err instanceof Error ? err.message : String(err)}`;
      runtime.writeErr(`Error: ${errMsg}\n`);
      runtime.writeOut = rawWriteOut;
      if (runtime.format === "json") {
        const envelope = buildErrorEnvelope({
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          gating: runtime.gating,
          code: "invalid-argument",
          message: errMsg,
          configOverrides: runtime.configOverrides,
        }) as unknown as CliEnvelope;
        const rendered = emitJsonEnvelope(runtime, envelope);
        return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: rendered, envelope };
      }
      return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: errMsg };
    }
  }

  return result;
}

export interface StoredRunDiffOptions {
  includeLockfiles?: boolean | undefined;
  maxDiffBytes?: number | undefined;
  noNoiseReduction?: boolean | undefined;
}

export interface StoredRunAdjudicationInput {
  ledger: Ledger<unknown, string>;
  gating?: boolean | undefined;
  target?: "working-tree" | "staged" | "base" | "pr" | "patch" | undefined;
  base?: string | undefined;
  head?: string | undefined;
  prNumber?: string | undefined;
  rawPatchText?: string | undefined;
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
  evidence?: Evidence[] | undefined;
  allowClientEvidence?: boolean | undefined;
  check?: string | string[] | undefined;
  checks?: string[] | undefined;
  checkCwd?: string | undefined;
  checkTimeout?: number | undefined;
  checkEnv?: string[] | undefined;
  checkEnvInherit?: boolean | undefined;
  escalateOnReview?: boolean | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  stderr?: ((msg: string) => void) | undefined;
}

export type StoredRunAdjudicationResult =
  | {
      ok: true;
      verdict: Adjudication["verdict"];
      status: CliStatus;
      exitCode: ExitCode;
      settlements: number;
      conflicts: number;
      adjudication: Adjudication;
      reply: string;
    }
  | { ok: false; message: string };

/**
 * Shared adjudication core used by MCP `dissent_adjudicate` so gate re-evaluation,
 * `schemaHash` verification, diff binding, isolated check execution, and exit-code computation
 * never drift from CLI.
 */
export async function adjudicateStoredRun(
  input: StoredRunAdjudicationInput,
): Promise<StoredRunAdjudicationResult> {
  if (input.gating === false) {
    return {
      ok: false,
      message: "Cannot adjudicate a non-gating ask run.",
    };
  }

  const runtime = createPipelineRuntime({
    cwd: input.repoPath,
    stdout: () => {},
    stderr: input.stderr ?? (() => {}),
  });

  const hasClientEvidence = Boolean(input.evidence && input.evidence.length > 0);
  if (hasClientEvidence && !input.allowClientEvidence) {
    return {
      ok: false,
      message:
        "Client-supplied evidence is disabled on MCP server by default. Provide an allowlisted 'check' command or start MCP with --allow-client-evidence.",
    };
  }

  if (!input.diffSha) {
    return {
      ok: false,
      message: "Stored run is missing diffSha; cannot safely adjudicate without diff binding.",
    };
  }

  // Re-verify the stored diff against the repository before executing checks or settling claims.
  if (input.target === "patch") {
    if (input.rawPatchText === undefined) {
      return {
        ok: false,
        message: "Stored patch run is missing rawPatchText; cannot verify patch diff binding.",
      };
    }
    const expectedSourceSha = input.sourceSha256 ?? input.diffSha;
    const actualSourceSha = crypto.createHash("sha256").update(input.rawPatchText).digest("hex");
    if (actualSourceSha !== expectedSourceSha) {
      return {
        ok: false,
        message: `Stored patch source SHA mismatch (expected ${expectedSourceSha}, current ${actualSourceSha}). Re-run dissent_review before adjudicating.`,
      };
    }
  } else if (input.target && input.target !== "pr") {
    try {
      const currentDiff = loadDiff({
        cwd: input.repoPath,
        staged: input.target === "staged",
        base: input.target === "base" ? input.base : undefined,
        includeLockfiles: input.diffOptions?.includeLockfiles,
        noNoiseReduction: input.diffOptions?.noNoiseReduction,
        maxDiffBytes: input.diffOptions?.maxDiffBytes,
      });
      if (currentDiff.meta.sha256 !== input.diffSha) {
        return {
          ok: false,
          message: `Stored diff SHA mismatch (expected ${input.diffSha}, current ${currentDiff.meta.sha256}). Re-run dissent_review on the current code before adjudicating.`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        message: `Failed to verify stored diff binding: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const evidenceList: Evidence[] = [...(input.evidence ?? [])];
  let serverExecutedCheck = false;
  let checkResults: CheckRunResult[] = [];
  const rawCheckList = [
    ...(Array.isArray(input.check) ? input.check : input.check ? [input.check] : []),
    ...(input.checks ?? []),
  ];
  if (rawCheckList.length > 0) {
    let wt: WorktreeSession | undefined;
    try {
      const specs = normalizeCheckSpecs(rawCheckList);
      const gitRoot = resolveGitRoot(input.repoPath);
      let effectiveCwd = input.repoPath;
      if (input.target === "base" || input.target === "pr" || input.target === "patch") {
        wt = await createIsolatedWorktree({
          cwd: gitRoot,
          baseRef: input.base,
          pr: input.prNumber,
          patchText: input.rawPatchText,
        });
        effectiveCwd = wt.worktreePath;
        if (input.target === "pr") {
          const prDiff = loadDiff({
            cwd: effectiveCwd,
            pr: input.prNumber,
            includeLockfiles: input.diffOptions?.includeLockfiles,
            noNoiseReduction: input.diffOptions?.noNoiseReduction,
            maxDiffBytes: input.diffOptions?.maxDiffBytes,
          });
          if (prDiff.meta.sha256 !== input.diffSha) {
            return {
              ok: false,
              message: `PR diff SHA changed since review (expected ${input.diffSha}, got ${prDiff.meta.sha256}). Re-run dissent_review before adjudicating.`,
            };
          }
        }
      }

      if (input.checkCwd) {
        const boundaryRoot = wt ? effectiveCwd : gitRoot;
        effectiveCwd = resolveContainedCheckCwd(boundaryRoot, effectiveCwd, input.checkCwd);
      }

      const extraEnv = parseCheckEnvEntries(input.checkEnv);
      checkResults = await executeNamedChecks(specs, {
        cwd: effectiveCwd,
        isFreshWorktree: Boolean(wt),
        worktreeRoot: wt?.worktreePath,
        hostRepoRoot: gitRoot,
        timeoutMs: input.checkTimeout ?? input.timeoutMs ?? 120_000,
        signal: input.signal,
        inheritEnv: input.checkEnvInherit,
        baseEnv: buildCheckBaseEnv(undefined),
        extraEnv,
        quiet: false,
        writeErr: input.stderr ?? (() => {}),
      });
      for (const checkRes of checkResults) {
        evidenceList.push(createCheckEvidence(checkRes, input.diffSha));
      }
      serverExecutedCheck = true;
    } catch (err) {
      return {
        ok: false,
        message: `Failed to run adjudication check: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (wt) await wt.cleanup();
    }
  }

  if (evidenceList.length === 0) {
    return {
      ok: false,
      message: "At least one evidence item or check command must be provided for adjudication.",
    };
  }

  const envelopePreset = input.preset
    ? {
        id: input.preset.id,
        version: input.preset.version,
        templateHash: "",
        ...(input.preset.schemaHash !== undefined ? { schemaHash: input.preset.schemaHash } : {}),
        ...(input.preset.options !== undefined ? { options: input.preset.options } : {}),
      }
    : undefined;
  const schemaRes = resolveSchemaPresetForAdjudication(
    {
      isEnvelope: true,
      envelopePreset,
      hadExplicitNullGate: !input.preset?.id,
    },
    runtime,
  );
  if (!schemaRes.ok) {
    return { ok: false, message: schemaRes.failure.output };
  }

  const analyzeRes = analyze(
    "adjudicate",
    input.ledger,
    schemaRes.value,
    {
      parsedRoutes: [],
      effectiveRoutes: [],
      matchedAuthorRoutes: [],
      excludeAuthor: false,
      authorExclusionMatched: true,
    },
    undefined,
    runtime,
  );
  if (!analyzeRes.ok) {
    return { ok: false, message: analyzeRes.failure.output };
  }

  const adjRes = await runAdjudicationStage(
    input.ledger,
    evidenceList,
    input.escalateOnReview ?? true,
    runtime,
  );
  if (!adjRes.ok) {
    return { ok: false, message: adjRes.failure.output };
  }

  const adj = adjRes.value.adjudicationResult!;
  const checkEnvMissing = checkResults.some((r) => r.envMissing);
  let { status, exitCode } = computeStatusAndExitCode({
    gating: true,
    answeredCount: input.ledger.quorum.answered,
    consistentAnsweredCount: analyzeRes.value.consistentAnsweredCount,
    totalWitnesses: input.ledger.quorum.listed,
    adjudicationVerdict: adj.verdict,
    truncatedDiff: Boolean(input.truncated),
    verdictGateBlocked: analyzeRes.value.gateEnvelope?.blocked ?? false,
    checkEnvMissing,
  });

  // Client-supplied evidence / structural receipts are non-gating
  // without a server-executed check bound to the verified diff.
  let effectiveVerdict = adj.verdict;
  let nonGatingNote = "";
  if (!serverExecutedCheck) {
    if (effectiveVerdict === "confirmed") {
      effectiveVerdict = "uncertain";
    }
    if (exitCode === EXIT_CODES.CLEAN || status === "clear") {
      status = "review-required";
      exitCode = EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;
    }
    nonGatingNote =
      "\n\n> Note: Client-supplied evidence (including structural offline receipts) is non-gating until signed sandboxes exist; a server-executed allowlisted check is required for exit 0 clearance.";
  }

  const checksSummary = checkResults.length > 0 ? toCheckSummaryEntries(checkResults) : undefined;
  const reply =
    `### Dissent Adjudication Report\n\n` +
    `- **Verdict:** ${effectiveVerdict.toUpperCase()}\n` +
    `- **Status:** ${status}\n` +
    `- **Exit Code:** ${exitCode}\n` +
    `- **Settlements (${adj.settlements.length}):** ${adj.settlements.map((s) => s.path).join(", ") || "none"}\n` +
    `- **Conflicts (${adj.conflicts.length}):** ${adj.conflicts.map((c) => c.path).join(", ") || "none"}\n\n` +
    formatLedger(input.ledger, { adjudication: adj }) +
    formatChecksSection(checksSummary) +
    nonGatingNote;

  return {
    ok: true,
    verdict: effectiveVerdict,
    status,
    exitCode,
    settlements: adj.settlements.length,
    conflicts: adj.conflicts.length,
    adjudication: adj,
    reply,
  };
}
