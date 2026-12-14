import path from "node:path";
import { corroborate, DissentArgumentError, type Evidence, type Ledger } from "dissent";
import type { LanguageModel } from "ai";
import { resolveGitRoot } from "../context-loader.js";
import { createWitnessModels, type ModelResolverDeps, type ParsedWitnessRoute } from "../models.js";
import {
  runCheckCommand,
  parseCheckEnvEntries,
  resolveContainedCheckCwd,
  type CheckRunResult,
} from "../check-runner.js";
import {
  checkSpecsMatch,
  createDirectoryManifestReader,
  detectAutoChecks,
  formatCheckSpecDisplay,
  type NamedCheckSpec,
} from "../auto-check.js";
import { createIsolatedWorktree, type WorktreeSession } from "../worktree.js";
import { createCheckEvidence, loadEvidenceFile } from "../evidence-loader.js";
import { resolveRunOutcome, EXIT_CODES } from "../exit-codes.js";
import { extractHttpStatusCode, formatHttpStatusHint, type CliErrorCode } from "../errors.js";
import {
  buildCheckBaseEnv,
  emitJsonEnvelope,
  fail,
  toCheckSummaryEntries,
  writeAtomicJson,
  type CliEnvelope,
  type DispatchState,
  type PipelinePolicy,
  type PipelineRuntime,
  type PromptState,
  type ResolvedInputState,
  type RoutesState,
  type SchemaPresetState,
  type StageResult,
} from "./types.js";

export async function executeNamedChecks(
  specs: NamedCheckSpec[],
  options: {
    cwd: string;
    isFreshWorktree?: boolean | undefined;
    worktreeRoot?: string | undefined;
    hostRepoRoot?: string | undefined;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
    inheritEnv?: boolean | undefined;
    baseEnv?: NodeJS.ProcessEnv | undefined;
    extraEnv?: Record<string, string> | undefined;
    showCheckOutput?: boolean | undefined;
    quiet: boolean;
    writeErr: (m: string) => void;
  },
): Promise<CheckRunResult[]> {
  const results: CheckRunResult[] = [];
  for (const spec of specs) {
    if (options.signal?.aborted) break;
    if (!options.quiet) {
      options.writeErr(`[check] Running ${formatCheckSpecDisplay(spec)}\n`);
    }
    const res = await runCheckCommand(spec.command, {
      cwd: options.cwd,
      name: spec.name,
      source: spec.source,
      stack: spec.stack,
      scriptBody: spec.scriptBody,
      isFreshWorktree: options.isFreshWorktree,
      worktreeRoot: options.worktreeRoot,
      hostRepoRoot: options.hostRepoRoot,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      inheritEnv: options.inheritEnv,
      baseEnv: options.baseEnv,
      extraEnv: options.extraEnv,
    });
    results.push(res);
    if (!options.quiet) {
      const outcomeLabel = res.envMissing ? "env-missing" : res.outcome;
      options.writeErr(
        `[check] Outcome (${spec.name}): ${outcomeLabel} (exit ${res.exitCode}, ${res.durationMs}ms)\n`,
      );
    }
    if (options.showCheckOutput) {
      if (res.stdout) options.writeErr(`[check stdout (${spec.name})]\n${res.stdout}\n`);
      if (res.stderr) options.writeErr(`[check stderr (${spec.name})]\n${res.stderr}\n`);
    }
  }
  if (results.length > 1 && !options.quiet) {
    const summary = results
      .map(
        (r, i) =>
          `${r.name ?? `check-${i + 1}`}: ${r.envMissing ? "ENV-MISSING" : r.outcome.toUpperCase()}`,
      )
      .join(" · ");
    options.writeErr(`[check] Summary: ${summary}\n`);
  }
  return results;
}

function buildPartialLedgerFromSettled(
  settledWitnesses: Map<string, any>,
  routes: ParsedWitnessRoute[],
): Record<string, unknown> {
  const witnessesObj: Record<string, unknown> = {};
  let answered = 0;
  let failed = 0;
  let excluded = 0;
  for (const [label, rec] of settledWitnesses.entries()) {
    witnessesObj[label] = rec;
    if (rec?.status === "answered") answered++;
    else if (rec?.status === "failed") failed++;
    else if (rec?.status === "excluded") excluded++;
  }
  return {
    protocol: "dissent-ledger/1",
    partial: true,
    quorum: {
      listed: routes.length,
      answered,
      failed,
      excluded,
    },
    witnesses: witnessesObj,
  };
}

export function handleInterruptedDispatch(
  signal: AbortSignal,
  settledWitnesses: Map<string, any>,
  input: ResolvedInputState | undefined,
  schemaState: SchemaPresetState,
  routesState: RoutesState,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
): StageResult<DispatchState> {
  const reason = signal.reason as { signalName?: string } | undefined;
  const signalName = reason?.signalName === "SIGTERM" ? "SIGTERM" : "SIGINT";
  const { status, exitCode } = resolveRunOutcome({ kind: "interrupted", signal: signalName });
  const partialLedger = buildPartialLedgerFromSettled(settledWitnesses, routesState.parsedRoutes);

  const partialEnvelope: CliEnvelope = {
    protocol: "dissent-cli/1",
    exitCode,
    status,
    gating: policy.gating,
    blind: policy.blind,
    ...(schemaState.presetMeta ? { preset: schemaState.presetMeta } : {}),
    ...(input?.kind === "review"
      ? {
          diff: input.diffRes.meta,
          contextFiles: input.contextRes.contextFiles,
          contextBytes: input.contextRes.contextBytes,
          blockedFiles: input.allBlocked,
          omittedFiles: Array.from(
            new Set([...input.diffRes.meta.omittedFiles, ...input.contextRes.omittedFiles]),
          ),
          unavailableContextFiles: input.contextRes.unavailableContextFiles,
        }
      : input?.kind === "ask"
        ? {
            contextFiles: input.contextRes.contextFiles,
            contextBytes: input.contextRes.contextBytes,
            blockedFiles: input.contextRes.blockedFiles,
          }
        : {}),
    ...(policy.configOverrides && policy.configOverrides.length > 0
      ? { configOverrides: policy.configOverrides }
      : {}),
    ledger: partialLedger,
  };

  if (policy.saveLedger) {
    try {
      writeAtomicJson(path.resolve(runtime.cwd, policy.saveLedger), partialEnvelope);
    } catch {
      // Best-effort partial save
    }
  }

  runtime.writeErr(
    `[interrupted] Received ${signalName}; settled ${(partialLedger["quorum"] as { answered: number }).answered}/${routesState.parsedRoutes.length} witness(es).\n`,
  );

  if (policy.format === "json") {
    const rendered = emitJsonEnvelope(runtime, partialEnvelope);
    return { ok: false, failure: { exitCode, envelope: partialEnvelope, output: rendered } };
  }

  return {
    ok: false,
    failure: { exitCode, envelope: partialEnvelope, output: `Interrupted (${signalName})` },
  };
}

export async function dispatch(
  input: ResolvedInputState,
  schemaState: SchemaPresetState,
  routesState: RoutesState,
  promptState: PromptState,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
): Promise<StageResult<DispatchState>> {
  if (input.kind === "adjudicate") {
    const adj = input.adjudicateOpts;
    const evidenceList: Evidence[] = [];
    if (adj.evidence && adj.evidence.length > 0) {
      for (const evPath of adj.evidence) {
        try {
          evidenceList.push(...loadEvidenceFile(evPath, runtime.cwd));
        } catch (err) {
          return fail(
            runtime,
            `Error loading evidence file '${evPath}': ${err instanceof Error ? err.message : String(err)}\n`,
            "Evidence load error",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "evidence-invalid",
          );
        }
      }
    }

    let checkResults: CheckRunResult[] = [];
    if (input.resolvedChecks.length > 0) {
      let checkCwd: string;
      let extraEnv: Record<string, string> | undefined;
      let gitRoot: string;
      try {
        gitRoot = resolveGitRoot(runtime.cwd);
        checkCwd = resolveContainedCheckCwd(gitRoot, runtime.cwd, adj.checkCwd);
        if (adj.checkEnv) {
          extraEnv = parseCheckEnvEntries(adj.checkEnv);
        }
      } catch (err) {
        return fail(
          runtime,
          `Error: ${err instanceof Error ? err.message : String(err)}\n`,
          err instanceof Error ? err.message : "Invalid check options",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "invalid-argument",
        );
      }

      checkResults = await executeNamedChecks(input.resolvedChecks, {
        cwd: checkCwd,
        hostRepoRoot: gitRoot,
        timeoutMs: adj.checkTimeout ?? 60_000,
        signal: adj.signal,
        inheritEnv: adj.checkEnvInherit,
        baseEnv: buildCheckBaseEnv(runtime.deps.env),
        extraEnv,
        showCheckOutput: adj.showCheckOutput,
        quiet: policy.quiet,
        writeErr: runtime.writeErr,
      });
      const diffSha = ((input.ledger as any).diff?.sha256 ?? input.envelopeDiffSha ?? "") as string;
      for (const checkResult of checkResults) {
        evidenceList.push(createCheckEvidence(checkResult, diffSha));
      }
    }

    if (policy.requireOfflineReceipt) {
      const missingReceipt = evidenceList.some((ev) => !(ev as { receipt?: unknown }).receipt);
      if (missingReceipt) {
        return fail(
          runtime,
          "Error: --require-offline-receipt requires every evidence item to include a valid receipt.\n",
          "Missing offline receipt",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "evidence-invalid",
        );
      }
    }

    if (evidenceList.length === 0) {
      return fail(
        runtime,
        "Error: At least one --evidence file or --check command must be provided for adjudication.\n",
        "No evidence provided",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "evidence-invalid",
      );
    }

    return {
      ok: true,
      value: {
        ledger: input.ledger,
        checkResults: checkResults.length > 0 ? checkResults : undefined,
        evidenceList,
      },
    };
  }

  // review / ask witness dispatch
  const mergedModelDeps: ModelResolverDeps = {
    ...runtime.deps.modelResolverDeps,
    env: runtime.deps.modelResolverDeps?.env ?? runtime.deps.env,
  };
  let witnessModels: Record<string, LanguageModel> = {};
  try {
    witnessModels = await createWitnessModels(routesState.parsedRoutes, mergedModelDeps);
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    const code: CliErrorCode = /API_KEY|api key|missing.*key/i.test(errText)
      ? "missing-api-key"
      : "model-init-error";
    return fail(
      runtime,
      `Error initializing models: ${errText}\n`,
      "Model init error",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      code,
    );
  }

  const opts = input.kind === "review" ? input.reviewOpts : input.askOpts;
  const settledWitnesses = new Map<string, any>();

  let checkResults: CheckRunResult[] = [];
  if (input.kind === "review" && input.resolvedChecks.length > 0) {
    const rev = input.reviewOpts;
    const gitRoot = resolveGitRoot(runtime.cwd);
    let checkCwd: string;
    let worktreeSession: WorktreeSession | undefined;
    if (rev.worktree && (rev.base || rev.pr || rev.patchFile || rev.stdin || rev.staged)) {
      try {
        const usePatchApply = Boolean(rev.patchFile || rev.stdin || rev.staged);
        worktreeSession = await createIsolatedWorktree({
          cwd: gitRoot,
          baseRef: usePatchApply ? rev.base : undefined,
          pr: rev.pr,
          headSha: rev.pr ? input.diffRes.meta.head : undefined,
          patchText: usePatchApply ? input.diffRes.rawPatchText : undefined,
        });
      } catch (err) {
        return fail(
          runtime,
          `Error setting up isolated worktree for check: ${err instanceof Error ? err.message : String(err)}\n`,
          "Worktree setup error",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "worktree-error",
        );
      }
    }

    try {
      try {
        checkCwd = resolveContainedCheckCwd(
          gitRoot,
          runtime.cwd,
          rev.checkCwd,
          worktreeSession?.worktreePath,
        );
      } catch (err) {
        return fail(
          runtime,
          `Error: ${err instanceof Error ? err.message : String(err)}\n`,
          err instanceof Error ? err.message : "Invalid --check-cwd",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "invalid-argument",
        );
      }

      if (worktreeSession && input.resolvedChecks.some((c) => c.source === "auto-check")) {
        const wtDetected = detectAutoChecks(
          createDirectoryManifestReader(checkCwd, worktreeSession.worktreePath),
        );
        if (!checkSpecsMatch(wtDetected, input.resolvedChecks)) {
          return fail(
            runtime,
            "Error: Auto-detected checks in isolated worktree differ from reviewed-revision preview; aborting before execution.\n",
            "Auto-check mismatch between preview and worktree",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "auto-check-mismatch",
          );
        }
      }

      const extraEnv = rev.checkEnv ? parseCheckEnvEntries(rev.checkEnv) : undefined;
      checkResults = await executeNamedChecks(input.resolvedChecks, {
        cwd: checkCwd,
        isFreshWorktree: Boolean(worktreeSession),
        worktreeRoot: worktreeSession?.worktreePath,
        hostRepoRoot: gitRoot,
        timeoutMs: rev.checkTimeout ?? 60_000,
        signal: rev.signal,
        inheritEnv: rev.checkEnvInherit,
        baseEnv: buildCheckBaseEnv(runtime.deps.env),
        extraEnv,
        showCheckOutput: rev.showCheckOutput,
        quiet: policy.quiet,
        writeErr: runtime.writeErr,
      });
    } finally {
      if (worktreeSession) {
        await worktreeSession.cleanup();
      }
    }

    if (rev.signal?.aborted) {
      return handleInterruptedDispatch(
        rev.signal,
        settledWitnesses,
        input,
        schemaState,
        routesState,
        policy,
        runtime,
      );
    }

    // Fail before LLM spend when environment dependencies are missing and no real code failure occurred.
    const hasRealFail = checkResults.some((r) => r.outcome === "fail");
    const envMissingResults = checkResults.filter((r) => r.envMissing);
    if (!hasRealFail && envMissingResults.length > 0) {
      const names = envMissingResults.map((r) => r.name ?? r.command).join(", ");
      const envMsg = `Missing check runtime dependencies in environment for: ${names}. Skipping witness calls before spend (exit 1).`;
      runtime.writeErr(`Error: ${envMsg}\n`);
      const checksSummary = toCheckSummaryEntries(checkResults);
      const errEnvelope: CliEnvelope = {
        protocol: "dissent-cli/1",
        exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        status: "error",
        gating: true,
        blind: true,
        preset: schemaState.presetMeta,
        diff: input.diffRes.meta,
        checks: checksSummary,
        ...(policy.configOverrides && policy.configOverrides.length > 0
          ? { configOverrides: policy.configOverrides }
          : {}),
        ledger: null,
        error: { code: "check-env-missing", message: envMsg },
      };
      if (policy.saveLedger) {
        writeAtomicJson(path.resolve(runtime.cwd, policy.saveLedger), errEnvelope);
      }
      if (policy.format === "json") {
        const rendered = emitJsonEnvelope(runtime, errEnvelope);
        return {
          ok: false,
          failure: {
            exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            envelope: errEnvelope,
            output: rendered,
          },
        };
      }
      return {
        ok: false,
        failure: {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          envelope: errEnvelope,
          output: envMsg,
        },
      };
    }
  }

  const corroborateFn = runtime.deps.customCorroborate ?? corroborate;
  const provenance =
    input.kind === "review" &&
    routesState.excludeAuthor &&
    routesState.matchedAuthorRoutes.length > 0
      ? { authorModels: routesState.matchedAuthorRoutes, excludeAuthor: true }
      : undefined;

  let ledger: Ledger<unknown, string>;
  try {
    const maxOutputTokens = policy.maxOutputTokens;
    const witnessesPayload =
      maxOutputTokens !== undefined
        ? Object.fromEntries(
            Object.entries(witnessModels).map(([k, model]) => [
              k,
              { model, settings: { maxOutputTokens } },
            ]),
          )
        : witnessModels;
    const corroborateOpts: Parameters<typeof corroborateFn>[0] = {
      witnesses: witnessesPayload as any,
      schema: schemaState.aiSchema as any,
      compare: schemaState.compare as any,
      strictCoverage: schemaState.strictCoverage,
      ...(promptState.instructions ? { instructions: promptState.instructions } : {}),
      prompt: promptState.prompt,
      maxRetries: policy.maxRetries,
      maxConcurrency: policy.maxConcurrency,
      timeout: { totalMs: policy.timeoutMs },
      onWitness: (label, record) => {
        settledWitnesses.set(label, record);
        if (!policy.quiet) {
          runtime.writeErr(`[settled] ${label}: ${record.status} (${record.durationMs}ms)\n`);
        }
      },
    };
    if (provenance) {
      corroborateOpts.provenance = provenance;
    }
    if (opts.signal) {
      corroborateOpts.abortSignal = opts.signal;
    }

    ledger = await corroborateFn(corroborateOpts);
  } catch (err) {
    if (opts.signal?.aborted) {
      return handleInterruptedDispatch(
        opts.signal,
        settledWitnesses,
        input,
        schemaState,
        routesState,
        policy,
        runtime,
      );
    }
    const exitCode = DissentArgumentError.isInstance(err)
      ? EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR
      : EXIT_CODES.ALL_PROVIDERS_FAILED;
    const statusHint = formatHttpStatusHint(extractHttpStatusCode(err));
    const errText = err instanceof Error ? err.message : String(err);
    const fullErrMsg = statusHint
      ? `Corroborate execution failed: ${errText}\n${statusHint}\n`
      : `Corroborate execution failed: ${errText}\n`;
    return fail(
      runtime,
      fullErrMsg,
      "Corroborate failed",
      exitCode,
      DissentArgumentError.isInstance(err) ? "invalid-argument" : "corroborate-failed",
    );
  }

  const evidenceList: Evidence[] = [];
  if (input.kind === "review") {
    for (const checkResult of checkResults) {
      evidenceList.push(createCheckEvidence(checkResult, input.diffRes.meta.sha256));
    }
    if (input.reviewOpts.evidence) {
      for (const evPath of input.reviewOpts.evidence) {
        try {
          evidenceList.push(...loadEvidenceFile(evPath, runtime.cwd));
        } catch (err) {
          return fail(
            runtime,
            `Error loading evidence file '${evPath}': ${err instanceof Error ? err.message : String(err)}\n`,
            "Evidence load error",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "evidence-invalid",
          );
        }
      }
    }
  }

  return {
    ok: true,
    value: {
      ledger,
      checkResults: checkResults.length > 0 ? checkResults : undefined,
      evidenceList,
    },
  };
}
