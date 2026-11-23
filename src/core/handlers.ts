import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  corroborate,
  adjudicate,
  formatLedger,
  DissentArgumentError,
  type Evidence,
  type Ledger,
  type Adjudication,
} from "dissent";
import type { LanguageModel } from "ai";
import { loadDiff, loadContext, type LoadedDiffResult } from "./context-loader.js";
import {
  resolvePreset,
  evaluateVerdictGate,
  type ResolvedPreset,
  type PresetGateRule,
} from "./presets.js";
import { loadAndNormalizeSchema } from "./schema-loader.js";
import {
  resolveWitnessRoutes,
  createWitnessModels,
  resolveAuthorExclusions,
  type ModelResolverDeps,
  type ParsedWitnessRoute,
} from "./models.js";
import { runCheckCommand, type CheckRunResult } from "./check-runner.js";
import { createIsolatedWorktree, type WorktreeSession } from "./worktree.js";
import {
  createCheckEvidence,
  loadEvidenceFile,
  validateEvidenceAgainstPlan,
} from "./evidence-loader.js";
import { checkWitnessConsistency, type ConsistencyWarning } from "./consistency.js";
import {
  computeStatusAndExitCode,
  EXIT_CODES,
  type CliStatus,
  type ExitCode,
} from "./exit-codes.js";
import type { RepoConfig } from "./config.js";

export interface CommonHandlerDeps {
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  stdout?: ((msg: string) => void) | undefined;
  stderr?: ((msg: string) => void) | undefined;
  modelResolverDeps?: ModelResolverDeps | undefined;
  customCorroborate?: typeof corroborate | undefined;
}

export interface ReviewOptions {
  staged?: boolean | undefined;
  base?: string | undefined;
  pr?: string | undefined;
  patchFile?: string | undefined;
  stdin?: boolean | undefined;
  worktree?: boolean | undefined;
  models?: string[] | undefined;
  preset?: string | undefined;
  schema?: string | undefined;
  option?: string[] | undefined;
  strictFillRequired?: boolean | undefined;
  strictCoverage?: boolean | undefined;
  files?: string[] | undefined;
  contextMode?: "changed-files" | "diff-only" | undefined;
  check?: string | undefined;
  evidence?: string[] | undefined;
  authorModel?: string | undefined;
  excludeAuthor?: boolean | undefined;
  strictAuthorMatch?: boolean | undefined;
  format?: "text" | "json" | undefined;
  failOn?: "clear" | "warnings" | "review-required" | undefined;
  noEpistemicExit?: boolean | undefined;
  maxDiffBytes?: number | undefined;
  maxContextBytes?: number | undefined;
  allowTruncate?: boolean | undefined;
  includeLockfiles?: boolean | undefined;
  saveLedger?: string | undefined;
  allowSecretFiles?: string[] | undefined;
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  maxConcurrency?: number | undefined;
  maxOutputTokens?: number | undefined;
  dryRun?: boolean | undefined;
  quiet?: boolean | undefined;
  signal?: AbortSignal | undefined;
  repoConfig?: RepoConfig | undefined;
  configOverrides?: string[] | undefined;
}

export interface AskOptions {
  question?: string | undefined;
  promptFile?: string | undefined;
  stdin?: boolean | undefined;
  cmd?: string | undefined;
  cmdTimeout?: number | undefined;
  models?: string[] | undefined;
  preset?: string | undefined;
  schema?: string | undefined;
  option?: string[] | undefined;
  strictFillRequired?: boolean | undefined;
  strictCoverage?: boolean | undefined;
  files?: string[] | undefined;
  authorModel?: string | undefined;
  excludeAuthor?: boolean | undefined;
  format?: "text" | "json" | undefined;
  allowSecretFiles?: string[] | undefined;
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  maxConcurrency?: number | undefined;
  maxOutputTokens?: number | undefined;
  dryRun?: boolean | undefined;
  quiet?: boolean | undefined;
  signal?: AbortSignal | undefined;
  repoConfig?: RepoConfig | undefined;
  configOverrides?: string[] | undefined;
}

export interface AdjudicateOptions {
  ledgerPath: string;
  preset?: string | undefined;
  evidence?: string[] | undefined;
  check?: string | undefined;
  checkCwd?: string | undefined;
  requireOfflineReceipt?: boolean | undefined;
  escalateOnReview?: boolean | undefined;
  format?: "text" | "json" | undefined;
  noEpistemicExit?: boolean | undefined;
  quiet?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface GateEnvelopeResult {
  rule: PresetGateRule | null;
  blocked: boolean;
  triggeredBy: string[];
}

export interface CliEnvelope {
  protocol: "dissent-cli/1";
  exitCode: ExitCode;
  status: CliStatus;
  gating: boolean;
  blind: boolean;
  preset?: { id: string; version: number; templateHash: string; schemaHash?: string } | undefined;
  gate?: GateEnvelopeResult | null | undefined;
  diff?: LoadedDiffResult["meta"] | undefined;
  contextFiles?: string[] | undefined;
  contextBytes?: number | undefined;
  blockedFiles?: string[] | undefined;
  authorExclusionMatched?: boolean | undefined;
  consistencyWarnings?: ConsistencyWarning[] | undefined;
  configOverrides?: string[] | undefined;
  usage?: Record<string, unknown> | undefined;
  ledger?: unknown;
  adjudication?: unknown;
  rendered?: string | undefined;
}

export async function handleReview(
  options: ReviewOptions,
  deps: CommonHandlerDeps = {},
): Promise<{ exitCode: ExitCode; envelope?: CliEnvelope; output: string }> {
  const cwd = deps.cwd ?? process.cwd();
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));

  if (options.configOverrides && options.configOverrides.length > 0 && !options.quiet) {
    for (const override of options.configOverrides) {
      writeErr(`[config] ${override}\n`);
    }
  }

  // 1. Mutually exclusive target validation
  const targetFlags = [
    options.staged ? "--staged" : null,
    options.base ? `--base ${options.base}` : null,
    options.pr ? `--pr ${options.pr}` : null,
    options.patchFile ? `patch: ${options.patchFile}` : null,
    options.stdin ? "--stdin" : null,
  ].filter(Boolean);

  if (targetFlags.length > 1) {
    writeErr(`Error: Mutually exclusive diff targets specified: ${targetFlags.join(", ")}\n`);
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: "Mutually exclusive diff targets",
    };
  }

  // 2. Revision safety check for --check
  if (options.check) {
    if ((options.pr || options.patchFile || options.stdin) && !options.worktree) {
      writeErr(
        `Error: Cannot run --check against external or patch diffs (${targetFlags.join(", ")}) without an isolated worktree checkout. Pass --worktree to run in a temporary worktree.\n`,
      );
      return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Invalid --check target" };
    }
    if (options.staged && !options.worktree) {
      try {
        execFileSync("git", ["diff", "--quiet"], { cwd, stdio: "ignore" });
      } catch {
        writeErr(
          "Error: Cannot run --check on --staged with unstaged working-tree modifications without --worktree. Stash/commit unstaged changes or pass --worktree.\n",
        );
        return {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          output: "Dirty working tree for --staged --check",
        };
      }
    }
  }

  // 3. Load diff
  let diffRes: LoadedDiffResult;
  try {
    diffRes = loadDiff({
      cwd,
      staged: options.staged,
      base: options.base,
      pr: options.pr,
      patchFile: options.patchFile,
      stdin: options.stdin,
      includeLockfiles: options.includeLockfiles,
      maxDiffBytes: options.maxDiffBytes ?? options.repoConfig?.maxDiffBytes,
      allowSecretFiles: options.allowSecretFiles,
    });
  } catch (err) {
    writeErr(`Error loading diff: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Diff load error" };
  }

  if (!diffRes.diffText.trim() && !options.dryRun) {
    writeErr(
      "Error: No reviewable changes found in target diff after secret/lockfile filtering.\n",
    );
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "No reviewable changes" };
  }

  if (diffRes.meta.truncated && !options.allowTruncate && !options.dryRun) {
    writeErr(
      `Error: Diff size (${diffRes.meta.reviewedBytes} bytes) exceeds maximum limit. Truncated without --allow-truncate.\n`,
    );
    const { exitCode } = computeStatusAndExitCode({
      gating: true,
      answeredCount: 0,
      totalWitnesses: 0,
      truncatedDiff: true,
      noEpistemicExit: options.noEpistemicExit,
    });
    return { exitCode, output: "Diff truncated" };
  }

  // 4. Load context files
  const contextRes = loadContext({
    cwd,
    contextMode: options.contextMode ?? "changed-files",
    files: options.files,
    changedFiles: diffRes.changedFiles,
    maxContextBytes: options.maxContextBytes ?? options.repoConfig?.maxContextBytes,
    allowSecretFiles: options.allowSecretFiles,
    gitRev: options.staged
      ? ""
      : options.base
        ? "HEAD"
        : options.pr
          ? diffRes.meta.head
          : undefined,
  });

  const allBlocked = Array.from(
    new Set([...diffRes.meta.blockedFiles, ...contextRes.blockedFiles]),
  );

  // 5. Load preset & schema
  const presetName = options.preset ?? options.repoConfig?.preset ?? "code-review";
  let resolvedPreset: ResolvedPreset;
  try {
    resolvedPreset = resolvePreset(presetName, { customOptions: options.option });
  } catch (err) {
    writeErr(`Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Preset error" };
  }

  const effectiveStrictCoverage = options.strictCoverage ?? resolvedPreset.strictCoverage;
  const customSchemaInput = options.schema ?? options.repoConfig?.schema;
  let aiSchema;
  try {
    const schemaRes = loadAndNormalizeSchema(customSchemaInput ?? resolvedPreset.schema, {
      strictFillRequired: options.strictFillRequired,
      strictCoverage: effectiveStrictCoverage,
    });
    aiSchema = schemaRes.aiSchema;
    for (const w of schemaRes.warnings) {
      if (!options.quiet) writeErr(`[schema] ${w}\n`);
    }
  } catch (err) {
    writeErr(`Error loading schema: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Schema error" };
  }

  // 6. Model resolution
  const rawWitnessList =
    options.models ??
    options.repoConfig?.models ??
    (process.env["DISSENT_MODELS"] ? process.env["DISSENT_MODELS"].split(",") : []);

  let parsedRoutes: ParsedWitnessRoute[];
  try {
    parsedRoutes = resolveWitnessRoutes(rawWitnessList);
  } catch (err) {
    writeErr(`Error resolving models: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Model error" };
  }

  // Author exclusion setup & pre-dispatch check (resolve bare/dot-dash to canonical routes)
  const excludeAuthor = options.authorModel ? (options.excludeAuthor ?? true) : false;
  const matchedAuthorRoutes =
    excludeAuthor && options.authorModel
      ? resolveAuthorExclusions(parsedRoutes, options.authorModel)
      : [];
  let authorExclusionMatched = true;
  if (excludeAuthor && options.authorModel) {
    if (matchedAuthorRoutes.length === 0) {
      authorExclusionMatched = false;
      writeErr(
        `Warning: Author model '${options.authorModel}' did not match any requested witness identifiers (${parsedRoutes.map((r) => r.route).join(", ")}).\n`,
      );
      if (options.strictAuthorMatch) {
        return {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          output: "Strict author match failed",
        };
      }
    } else if (parsedRoutes.length - matchedAuthorRoutes.length < 2) {
      writeErr(
        `Error: Author exclusion leaves fewer than 2 witnesses (${parsedRoutes.length - matchedAuthorRoutes.length} remaining). Add more models or disable author exclusion.\n`,
      );
      return {
        exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        output: "Insufficient witnesses after author exclusion",
      };
    }
  }

  const maxOutputTokens = options.maxOutputTokens ?? options.repoConfig?.maxOutputTokens;

  let witnessModels: Record<string, LanguageModel> = {};
  if (!options.dryRun) {
    try {
      witnessModels = await createWitnessModels(parsedRoutes, deps.modelResolverDeps);
    } catch (err) {
      writeErr(`Error initializing models: ${err instanceof Error ? err.message : String(err)}\n`);
      return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Model init error" };
    }
  }

  // 7. Dry run short-circuit
  if (options.dryRun) {
    const dryRunOutput = {
      dryRun: true,
      routes: parsedRoutes,
      contextFiles: contextRes.contextFiles,
      contextBytes: contextRes.contextBytes,
      diff: diffRes.meta,
      blockedFiles: allBlocked,
      preset: { id: resolvedPreset.id, version: resolvedPreset.version },
      strictCoverage: effectiveStrictCoverage,
      maxOutputTokens,
      configOverrides: options.configOverrides,
    };
    const rendered = JSON.stringify(dryRunOutput, null, 2);
    writeOut(rendered + "\n");
    return { exitCode: EXIT_CODES.CLEAN, output: rendered };
  }

  // 8. Run --check if provided (BLIND: never pass check results into witness prompts)
  let checkResult: CheckRunResult | undefined;
  if (options.check) {
    if (!options.quiet) {
      writeErr(`[check] Running command: ${options.check}\n`);
    }

    let checkCwd = cwd;
    let worktreeSession: WorktreeSession | undefined;
    if (options.worktree && (options.pr || options.patchFile || options.stdin || options.staged)) {
      try {
        worktreeSession = await createIsolatedWorktree({
          cwd,
          baseRef: options.base,
          pr: options.pr,
          patchText:
            options.patchFile || options.stdin || options.staged ? diffRes.rawPatchText : undefined,
        });
        checkCwd = worktreeSession.worktreePath;
      } catch (err) {
        writeErr(
          `Error setting up isolated worktree for check: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Worktree setup error" };
      }
    }

    try {
      checkResult = await runCheckCommand(options.check, {
        cwd: checkCwd,
        timeoutMs: options.timeout ?? 60_000,
        signal: options.signal,
      });
    } finally {
      if (worktreeSession) {
        await worktreeSession.cleanup();
      }
    }

    if (!options.quiet) {
      writeErr(
        `[check] Outcome: ${checkResult.outcome} (exit ${checkResult.exitCode}, ${checkResult.durationMs}ms)\n`,
      );
    }
  }

  // 9. Execute corroborate
  const prompt = `${resolvedPreset.promptTemplate}\n\n=== Context Files ===\n${contextRes.contextText || "(No additional context files)"}\n\n=== Code Diff ===\n${diffRes.diffText}`;

  const provenance =
    excludeAuthor && matchedAuthorRoutes.length > 0
      ? { authorModels: matchedAuthorRoutes, excludeAuthor: true }
      : undefined;

  const corroborateFn = deps.customCorroborate ?? corroborate;
  const timeoutMs = options.timeout ?? options.repoConfig?.timeout ?? 180_000;

  let ledger: Ledger<unknown, string>;
  try {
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
      schema: aiSchema as any,
      compare: (customSchemaInput
        ? (options.repoConfig?.compare ?? {})
        : resolvedPreset.compare) as any,
      strictCoverage: effectiveStrictCoverage,
      prompt,
      maxRetries: options.maxRetries ?? options.repoConfig?.maxRetries ?? 0,
      maxConcurrency: options.maxConcurrency ?? options.repoConfig?.maxConcurrency ?? 4,
      timeout: { totalMs: timeoutMs },
      onWitness: (label, record) => {
        if (!options.quiet) {
          writeErr(`[settled] ${label}: ${record.status} (${record.durationMs}ms)\n`);
        }
      },
    };
    if (provenance) {
      corroborateOpts.provenance = provenance;
    }
    if (options.signal) {
      corroborateOpts.abortSignal = options.signal;
    }

    ledger = await corroborateFn(corroborateOpts);
  } catch (err) {
    writeErr(`Corroborate execution failed: ${err instanceof Error ? err.message : String(err)}\n`);
    const exitCode = DissentArgumentError.isInstance(err)
      ? EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR
      : EXIT_CODES.ALL_PROVIDERS_FAILED;
    return { exitCode, output: "Corroborate failed" };
  }

  // Author exclusion match check
  if (excludeAuthor && matchedAuthorRoutes.length > 0) {
    if (ledger.independence.excludedWitnesses.length === 0) {
      authorExclusionMatched = false;
      const warnMsg = `Warning: Author model '${matchedAuthorRoutes.join(", ")}' did not match any requested witness identifiers.\n`;
      writeErr(warnMsg);
      if (options.strictAuthorMatch) {
        return {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          output: "Strict author match failed",
        };
      }
    }
  }

  // Consistency checks & verdict gate across answered witnesses
  const consistencyWarnings: ConsistencyWarning[] = [];
  const answeredWitnessOutputs: Array<{ label: string; output: Record<string, unknown> }> = [];
  let unanimousContextInsufficient = false;
  let contextInsufficientCount = 0;

  for (const [label, wRecord] of Object.entries(ledger.witnesses)) {
    if (wRecord.status === "answered" && wRecord.output) {
      const wOutput = wRecord.output as Record<string, unknown>;
      answeredWitnessOutputs.push({ label, output: wOutput });
      if (wOutput["contextSufficient"] === false) {
        contextInsufficientCount++;
      }
      const wWarnings = checkWitnessConsistency(resolvedPreset.id, label, wOutput);
      consistencyWarnings.push(...wWarnings);
    }
  }

  if (ledger.quorum.answered > 0 && contextInsufficientCount === ledger.quorum.answered) {
    unanimousContextInsufficient = true;
  }

  const gateEnvelope: GateEnvelopeResult | null =
    !customSchemaInput && resolvedPreset.gate
      ? {
          rule: resolvedPreset.gate,
          ...evaluateVerdictGate(resolvedPreset.gate, answeredWitnessOutputs),
        }
      : null;

  // 10. Adjudicate if evidence or check is present
  const evidenceList: Evidence[] = [];
  if (checkResult) {
    evidenceList.push(createCheckEvidence(checkResult, diffRes.meta.sha256));
  }
  if (options.evidence) {
    for (const evPath of options.evidence) {
      evidenceList.push(...loadEvidenceFile(evPath));
    }
  }

  let adjudicationResult: Adjudication | undefined;
  if (evidenceList.length > 0) {
    const { valid, unbound } = validateEvidenceAgainstPlan(evidenceList, ledger.plan.fields);
    if (unbound.length > 0) {
      for (const u of unbound) {
        writeErr(`Error in evidence pointer: ${u.reason}\n`);
      }
      return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Unbound evidence pointers" };
    }
    adjudicationResult = await adjudicate(ledger, valid, {
      escalateOnReview: true,
    });
  }

  // Compute status and exit code
  const { status, exitCode } = computeStatusAndExitCode({
    gating: true,
    answeredCount: ledger.quorum.answered,
    totalWitnesses: ledger.quorum.listed,
    advisory: ledger.advisory,
    adjudicationVerdict: adjudicationResult?.verdict,
    failOn: options.failOn ?? options.repoConfig?.failOn ?? "review-required",
    noEpistemicExit: options.noEpistemicExit,
    unanimousContextInsufficient,
    truncatedDiff: diffRes.meta.truncated && !options.allowTruncate,
    verdictGateBlocked: gateEnvelope?.blocked ?? false,
  });

  const envelope: CliEnvelope = {
    protocol: "dissent-cli/1",
    exitCode,
    status,
    gating: true,
    blind: true,
    preset: customSchemaInput
      ? undefined
      : {
          id: resolvedPreset.id,
          version: resolvedPreset.version,
          templateHash: resolvedPreset.templateHash,
          schemaHash: resolvedPreset.schemaHash,
        },
    gate: gateEnvelope,
    diff: diffRes.meta,
    contextFiles: contextRes.contextFiles,
    contextBytes: contextRes.contextBytes,
    blockedFiles: allBlocked,
    authorExclusionMatched,
    consistencyWarnings,
    configOverrides: options.configOverrides,
    usage: ledger.usage as Record<string, unknown>,
    ledger,
    adjudication: adjudicationResult,
  };

  let rendered = "";
  if (options.format === "json" || options.repoConfig?.format === "json") {
    envelope.rendered = formatLedger(
      ledger,
      adjudicationResult ? { adjudication: adjudicationResult } : undefined,
    );
    rendered = JSON.stringify(envelope, null, 2);
    writeOut(rendered + "\n");
  } else {
    rendered = formatLedger(
      ledger,
      adjudicationResult ? { adjudication: adjudicationResult } : undefined,
    );
    if (gateEnvelope?.blocked) {
      rendered += `\n\n## Verdict gate: BLOCKED (${gateEnvelope.triggeredBy.join(", ")})\n`;
    }
    if (adjudicationResult) {
      rendered += `\n\n## Adjudication: ${adjudicationResult.verdict.toUpperCase()}\n`;
      rendered += `Verdict Reason: ${adjudicationResult.verdictReason}\n`;
    }
    if (consistencyWarnings.length > 0) {
      rendered += "\n\n## Consistency Warnings\n";
      for (const cw of consistencyWarnings) {
        rendered += `- [${cw.witnessLabel}] ${cw.message}\n`;
      }
    }
    writeOut(rendered + "\n");
  }

  if (options.saveLedger) {
    const savePath = path.resolve(cwd, options.saveLedger);
    fs.mkdirSync(path.dirname(savePath), { recursive: true });
    fs.writeFileSync(savePath, JSON.stringify(envelope, null, 2), "utf8");
  }

  return { exitCode, envelope, output: rendered };
}

export async function handleAsk(
  options: AskOptions,
  deps: CommonHandlerDeps = {},
): Promise<{ exitCode: ExitCode; envelope?: CliEnvelope; output: string }> {
  const cwd = deps.cwd ?? process.cwd();
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));

  if (options.configOverrides && options.configOverrides.length > 0 && !options.quiet) {
    for (const override of options.configOverrides) {
      writeErr(`[config] ${override}\n`);
    }
  }

  // 1. Resolve question input
  let questionText = options.question ?? "";
  if (options.stdin) {
    questionText = fs.readFileSync(0, "utf8");
  } else if (options.promptFile) {
    questionText = fs.readFileSync(path.resolve(cwd, options.promptFile), "utf8");
  }

  if (!questionText.trim()) {
    writeErr("Error: No question prompt provided.\n");
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "No question provided" };
  }

  // 2. Optional --cmd execution for context
  let cmdContext = "";
  if (options.cmd) {
    if (!options.quiet) {
      writeErr(`[cmd] Running host command for context: ${options.cmd}\n`);
    }
    const cmdRes = await runCheckCommand(options.cmd, {
      cwd,
      timeoutMs: options.cmdTimeout ?? 30_000,
      signal: options.signal,
    });
    cmdContext = `\n\n=== Command Output (${options.cmd}) ===\nExit code: ${cmdRes.exitCode}\n${cmdRes.stdout}\n${cmdRes.stderr}`;
  }

  // 3. Load context files
  const contextRes = loadContext({
    cwd,
    files: options.files,
    allowSecretFiles: options.allowSecretFiles,
  });

  // 4. Load preset & schema
  const presetName = options.preset ?? options.repoConfig?.preset ?? "ask-general";
  let resolvedPreset: ResolvedPreset;
  try {
    resolvedPreset = resolvePreset(presetName, { customOptions: options.option });
  } catch (err) {
    writeErr(`Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Preset error" };
  }

  const effectiveStrictCoverage = options.strictCoverage ?? resolvedPreset.strictCoverage;
  const customSchemaInput = options.schema ?? options.repoConfig?.schema;
  const maxOutputTokens = options.maxOutputTokens ?? options.repoConfig?.maxOutputTokens;
  let aiSchema;
  try {
    const schemaRes = loadAndNormalizeSchema(customSchemaInput ?? resolvedPreset.schema, {
      strictFillRequired: options.strictFillRequired,
      strictCoverage: effectiveStrictCoverage,
    });
    aiSchema = schemaRes.aiSchema;
    for (const w of schemaRes.warnings) {
      if (!options.quiet) writeErr(`[schema] ${w}\n`);
    }
  } catch (err) {
    writeErr(`Error loading schema: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Schema error" };
  }

  // 5. Models
  const rawWitnessList =
    options.models ??
    options.repoConfig?.models ??
    (process.env["DISSENT_MODELS"] ? process.env["DISSENT_MODELS"].split(",") : []);

  let parsedRoutes: ParsedWitnessRoute[];
  try {
    parsedRoutes = resolveWitnessRoutes(rawWitnessList);
  } catch (err) {
    writeErr(`Error resolving models: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Model error" };
  }

  if (options.dryRun) {
    const dryRunOutput = {
      dryRun: true,
      routes: parsedRoutes,
      contextFiles: contextRes.contextFiles,
      contextBytes: contextRes.contextBytes,
      preset: { id: resolvedPreset.id, version: resolvedPreset.version },
    };
    const rendered = JSON.stringify(dryRunOutput, null, 2);
    writeOut(rendered + "\n");
    return { exitCode: EXIT_CODES.CLEAN, output: rendered };
  }

  let witnessModels: Record<string, LanguageModel> = {};
  try {
    witnessModels = await createWitnessModels(parsedRoutes, deps.modelResolverDeps);
  } catch (err) {
    writeErr(`Error initializing models: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Model init error" };
  }

  const prompt = `${resolvedPreset.promptTemplate}\n\n=== Question ===\n${questionText}\n\n=== Context Files ===\n${contextRes.contextText || "(None)"}${cmdContext}`;

  const corroborateFn = deps.customCorroborate ?? corroborate;
  const timeoutMs = options.timeout ?? options.repoConfig?.timeout ?? 180_000;

  let ledger: Ledger<unknown, string>;
  try {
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
      schema: aiSchema as any,
      compare: (customSchemaInput
        ? (options.repoConfig?.compare ?? {})
        : resolvedPreset.compare) as any,
      strictCoverage: effectiveStrictCoverage,
      prompt,
      maxRetries: options.maxRetries ?? options.repoConfig?.maxRetries ?? 0,
      maxConcurrency: options.maxConcurrency ?? options.repoConfig?.maxConcurrency ?? 4,
      timeout: { totalMs: timeoutMs },
      onWitness: (label, record) => {
        if (!options.quiet) {
          writeErr(`[settled] ${label}: ${record.status} (${record.durationMs}ms)\n`);
        }
      },
    };
    if (options.signal) {
      corroborateOpts.abortSignal = options.signal;
    }

    ledger = await corroborateFn(corroborateOpts);
  } catch (err) {
    writeErr(`Corroborate execution failed: ${err instanceof Error ? err.message : String(err)}\n`);
    const exitCode = DissentArgumentError.isInstance(err)
      ? EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR
      : EXIT_CODES.ALL_PROVIDERS_FAILED;
    return { exitCode, output: "Corroborate failed" };
  }

  // Non-gating exit code computation: exit 0 as long as answered >= 1; exit 3 if answered == 0
  const { status, exitCode } = computeStatusAndExitCode({
    gating: false,
    answeredCount: ledger.quorum.answered,
    totalWitnesses: ledger.quorum.listed,
  });

  const envelope: CliEnvelope = {
    protocol: "dissent-cli/1",
    exitCode,
    status,
    gating: false,
    blind: false,
    preset: {
      id: resolvedPreset.id,
      version: resolvedPreset.version,
      templateHash: resolvedPreset.templateHash,
      schemaHash: resolvedPreset.schemaHash,
    },
    contextFiles: contextRes.contextFiles,
    contextBytes: contextRes.contextBytes,
    blockedFiles: contextRes.blockedFiles,
    authorExclusionMatched: true,
    consistencyWarnings: [],
    usage: ledger.usage as Record<string, unknown>,
    ledger,
  };

  let rendered = "";
  if (options.format === "json" || options.repoConfig?.format === "json") {
    envelope.rendered = formatLedger(ledger);
    rendered = JSON.stringify(envelope, null, 2);
    writeOut(rendered + "\n");
  } else {
    rendered = formatLedger(ledger);
    writeOut(rendered + "\n");
  }

  return { exitCode, envelope, output: rendered };
}

export async function handleAdjudicate(
  options: AdjudicateOptions,
  deps: CommonHandlerDeps = {},
): Promise<{
  exitCode: ExitCode;
  envelope?: CliEnvelope | undefined;
  output: string;
  adjudication?: Adjudication | undefined;
}> {
  const cwd = deps.cwd ?? process.cwd();
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));

  // 1. Guard against incompatible options: --require-offline-receipt with --check
  if (options.requireOfflineReceipt && options.check) {
    writeErr(
      "Error: Cannot use --require-offline-receipt with local --check (local checks do not mint offline-verification-v1 receipts).\n",
    );
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: "Incompatible options: --require-offline-receipt with --check",
    };
  }

  // 2. Validate ledger file existence
  const fullLedgerPath = path.resolve(cwd, options.ledgerPath);
  if (!fs.existsSync(fullLedgerPath)) {
    writeErr(`Error: Ledger file not found at '${fullLedgerPath}'.\n`);
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: "Ledger file not found",
    };
  }

  // 3. Parse ledger file (supports raw Ledger or CliEnvelope wrapper)
  let ledger: Ledger<unknown, string>;
  let envelopeDiffSha = "";
  let isEnvelope = false;
  let envelopePreset:
    | { id: string; version: number; templateHash: string; schemaHash?: string }
    | undefined;
  let hadExplicitNullGate = false;
  try {
    const raw = fs.readFileSync(fullLedgerPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed["protocol"] === "dissent-cli/1" && parsed["ledger"]) {
      isEnvelope = true;
      ledger = parsed["ledger"] as Ledger<unknown, string>;
      const diffMeta = parsed["diff"] as { sha256?: string } | undefined;
      envelopeDiffSha = diffMeta?.sha256 ?? "";
      envelopePreset = parsed["preset"] as
        | { id: string; version: number; templateHash: string; schemaHash?: string }
        | undefined;
      hadExplicitNullGate = parsed["gate"] === null;
    } else {
      ledger = parsed as unknown as Ledger<unknown, string>;
    }
  } catch (err) {
    writeErr(`Error parsing ledger file: ${err instanceof Error ? err.message : String(err)}\n`);
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: "Invalid ledger JSON",
    };
  }

  if (!ledger.plan || !ledger.witnesses || !ledger.quorum) {
    writeErr("Error: Provided file is not a valid Dissent ledger.\n");
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: "Invalid Dissent ledger format",
    };
  }

  // 3b. Resolve preset and re-evaluate verdict gate (B2)
  const answeredWitnessOutputs: Array<{ label: string; output: Record<string, unknown> }> = [];
  for (const [label, wRecord] of Object.entries(ledger.witnesses)) {
    if (wRecord.status === "answered" && wRecord.output) {
      answeredWitnessOutputs.push({ label, output: wRecord.output as Record<string, unknown> });
    }
  }

  let gateEnvelope: GateEnvelopeResult | null = null;
  let adjudicatedPresetMeta = envelopePreset;
  if (isEnvelope) {
    if (envelopePreset?.id) {
      const presetSpec =
        envelopePreset.version !== undefined
          ? `${envelopePreset.id}@${envelopePreset.version}`
          : envelopePreset.id;
      let resolvedPreset: ResolvedPreset;
      try {
        resolvedPreset = resolvePreset(presetSpec);
      } catch (err) {
        writeErr(
          `Error loading envelope preset '${presetSpec}' for gate evaluation: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          output: "Envelope preset unavailable",
        };
      }
      if (envelopePreset.schemaHash && resolvedPreset.schemaHash !== envelopePreset.schemaHash) {
        writeErr(
          `Error: Envelope preset '${presetSpec}' schemaHash mismatch (expected ${envelopePreset.schemaHash}, got ${resolvedPreset.schemaHash}).\n`,
        );
        return {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          output: "Envelope preset schemaHash mismatch",
        };
      }
      if (resolvedPreset.gate) {
        gateEnvelope = {
          rule: resolvedPreset.gate,
          ...evaluateVerdictGate(resolvedPreset.gate, answeredWitnessOutputs),
        };
      }
    } else if (!hadExplicitNullGate) {
      if (!options.preset) {
        writeErr(
          "Error: Envelope has no preset metadata for verdict gate evaluation. Pass --preset <name>.\n",
        );
        return {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          output: "Missing preset for gate evaluation",
        };
      }
      let resolvedPreset: ResolvedPreset;
      try {
        resolvedPreset = resolvePreset(options.preset);
      } catch (err) {
        writeErr(`Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`);
        return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Preset error" };
      }
      adjudicatedPresetMeta = {
        id: resolvedPreset.id,
        version: resolvedPreset.version,
        templateHash: resolvedPreset.templateHash,
        schemaHash: resolvedPreset.schemaHash,
      };
      if (resolvedPreset.gate) {
        gateEnvelope = {
          rule: resolvedPreset.gate,
          ...evaluateVerdictGate(resolvedPreset.gate, answeredWitnessOutputs),
        };
      }
    }
  } else {
    if (!options.preset) {
      writeErr(
        "Error: Raw ledger has no preset metadata for verdict gate evaluation. Pass --preset <name> or provide a dissent-cli/1 envelope.\n",
      );
      return {
        exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        output: "Raw ledger missing preset for gate evaluation",
      };
    }
    let resolvedPreset: ResolvedPreset;
    try {
      resolvedPreset = resolvePreset(options.preset);
    } catch (err) {
      writeErr(`Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`);
      return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: "Preset error" };
    }
    adjudicatedPresetMeta = {
      id: resolvedPreset.id,
      version: resolvedPreset.version,
      templateHash: resolvedPreset.templateHash,
      schemaHash: resolvedPreset.schemaHash,
    };
    if (resolvedPreset.gate) {
      gateEnvelope = {
        rule: resolvedPreset.gate,
        ...evaluateVerdictGate(resolvedPreset.gate, answeredWitnessOutputs),
      };
    }
  }

  // 4. Load evidence files
  const evidenceList: Evidence[] = [];
  if (options.evidence && options.evidence.length > 0) {
    for (const evPath of options.evidence) {
      try {
        const loaded = loadEvidenceFile(evPath);
        evidenceList.push(...loaded);
      } catch (err) {
        writeErr(
          `Error loading evidence file '${evPath}': ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return {
          exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          output: "Evidence load error",
        };
      }
    }
  }

  // 5. Run --check if provided
  if (options.check) {
    if (!options.quiet) {
      writeErr(`[check] Running command: ${options.check}\n`);
    }
    const checkResult = await runCheckCommand(options.check, {
      cwd: options.checkCwd ?? cwd,
      signal: options.signal,
    });
    if (!options.quiet) {
      writeErr(
        `[check] Outcome: ${checkResult.outcome} (exit ${checkResult.exitCode}, ${checkResult.durationMs}ms)\n`,
      );
    }
    const diffSha = ((ledger as any).diff?.sha256 ?? envelopeDiffSha ?? "") as string;
    const checkEv = createCheckEvidence(checkResult, diffSha);
    evidenceList.push(checkEv);
  }

  if (options.requireOfflineReceipt) {
    const missingReceipt = evidenceList.some((ev) => !(ev as { receipt?: unknown }).receipt);
    if (missingReceipt) {
      writeErr(
        "Error: --require-offline-receipt requires every evidence item to include a valid receipt.\n",
      );
      return {
        exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        output: "Missing offline receipt",
      };
    }
  }

  if (evidenceList.length === 0) {
    writeErr(
      "Error: At least one --evidence file or --check command must be provided for adjudication.\n",
    );
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: "No evidence provided",
    };
  }

  // 6. Post-validate evidence against plan fields
  const validation = validateEvidenceAgainstPlan(
    evidenceList,
    ledger.plan.fields as Record<string, unknown>,
  );
  if (validation.unbound.length > 0) {
    const reasons = validation.unbound.map((u) => u.reason).join("; ");
    writeErr(`Error: Unbound evidence pointer(s): ${reasons}\n`);
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: `Unbound evidence pointers: ${reasons}`,
    };
  }

  // 7. Adjudicate
  let adjudicationResult: Adjudication;
  try {
    adjudicationResult = await adjudicate(ledger, evidenceList, {
      escalateOnReview: options.escalateOnReview ?? true,
    });
  } catch (err) {
    writeErr(`Adjudication failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return {
      exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      output: "Adjudication failed",
    };
  }

  // 8. Compute exit code
  const { status, exitCode } = computeStatusAndExitCode({
    gating: true,
    answeredCount: ledger.quorum.answered,
    totalWitnesses: ledger.quorum.listed,
    adjudicationVerdict: adjudicationResult.verdict,
    noEpistemicExit: options.noEpistemicExit,
    verdictGateBlocked: gateEnvelope?.blocked ?? false,
  });

  const envelope: CliEnvelope = {
    protocol: "dissent-cli/1",
    exitCode,
    status,
    gating: true,
    blind: true,
    preset: adjudicatedPresetMeta,
    gate: gateEnvelope,
    authorExclusionMatched: true,
    consistencyWarnings: [],
    ledger,
    adjudication: adjudicationResult,
  };

  let rendered = "";
  if (options.format === "json") {
    rendered = JSON.stringify(envelope, null, 2);
    writeOut(rendered + "\n");
  } else {
    const gateHeader = gateEnvelope?.blocked
      ? `## Verdict gate: BLOCKED (${gateEnvelope.triggeredBy.join(", ")})\n\n`
      : "";
    rendered =
      gateHeader +
      `## Dissent Adjudication Report\n\n` +
      `- **Verdict:** ${adjudicationResult.verdict.toUpperCase()}\n` +
      `- **Status:** ${status}\n` +
      `- **Exit code:** ${exitCode}\n` +
      `- **Evidence items evaluated:** ${evidenceList.length}\n` +
      `- **Settlements (${adjudicationResult.settlements.length}):** ${adjudicationResult.settlements.map((s) => s.path).join(", ") || "none"}\n` +
      `- **Conflicts (${adjudicationResult.conflicts.length}):** ${adjudicationResult.conflicts.map((c) => c.path).join(", ") || "none"}\n\n` +
      formatLedger(ledger, { adjudication: adjudicationResult });
    writeOut(rendered + "\n");
  }

  return { exitCode, envelope, output: rendered, adjudication: adjudicationResult };
}
