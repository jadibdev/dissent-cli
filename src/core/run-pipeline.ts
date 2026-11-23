import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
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
import {
  loadDiff,
  loadContext,
  resolveGitRoot,
  type LoadedDiffResult,
  type LoadedContextResult,
} from "./context-loader.js";
import {
  resolvePreset,
  evaluateVerdictGate,
  type ResolvedPreset,
  type PresetGateRule,
} from "./presets.js";
import {
  loadAndNormalizeSchema,
  preflightSchemaAndPlan,
  type LoadedSchemaResult,
  type SchemaPreflightResult,
} from "./schema-loader.js";
import {
  resolveWitnessRoutes,
  createWitnessModels,
  resolveAuthorExclusions,
  getRouteKeyPresence,
  type ModelResolverDeps,
  type ParsedWitnessRoute,
} from "./models.js";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  estimateInputTokensPerWitness,
  fetchGatewayPricingCached,
  estimateRunCost,
  computeActualCost,
  PRICING_TABLE_DATE,
  type CostEstimate,
  type ModelPricingEntry,
} from "./pricing.js";
import {
  runCheckCommand,
  parseCheckEnvEntries,
  resolveContainedCheckCwd,
  type CheckRunResult,
} from "./check-runner.js";
import { createIsolatedWorktree, type WorktreeSession } from "./worktree.js";
import {
  createCheckEvidence,
  loadEvidenceFile,
  validateEvidenceAgainstPlan,
} from "./evidence-loader.js";
import { checkWitnessConsistency, type ConsistencyWarning } from "./consistency.js";
import {
  computeStatusAndExitCode,
  resolveRunOutcome,
  EXIT_CODES,
  type CliStatus,
  type ExitCode,
} from "./exit-codes.js";
import { buildErrorEnvelope, CliError, type CliErrorCode } from "./errors.js";
import { scanContentForSecrets, type SecretContentFinding } from "./secrets-filter.js";
import type { RepoConfig } from "./config.js";

const MAX_PROMPT_BYTES = 256 * 1024; // 256 KB

export interface CommonHandlerDeps {
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  stdout?: ((msg: string) => void) | undefined;
  stderr?: ((msg: string) => void) | undefined;
  modelResolverDeps?: ModelResolverDeps | undefined;
  customCorroborate?: typeof corroborate | undefined;
  onJsonEmitted?: (() => void) | undefined;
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
  checkCwd?: string | undefined;
  checkTimeout?: number | undefined;
  checkEnv?: string[] | undefined;
  checkEnvInherit?: boolean | undefined;
  showCheckOutput?: boolean | undefined;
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
  allowSecretContent?: boolean | undefined;
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  maxConcurrency?: number | undefined;
  maxOutputTokens?: number | undefined;
  maxInputTokens?: number | undefined;
  maxCost?: number | undefined;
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
  allowSecretContent?: boolean | undefined;
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  maxConcurrency?: number | undefined;
  maxOutputTokens?: number | undefined;
  maxInputTokens?: number | undefined;
  maxCost?: number | undefined;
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
  checkTimeout?: number | undefined;
  checkEnv?: string[] | undefined;
  checkEnvInherit?: boolean | undefined;
  showCheckOutput?: boolean | undefined;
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
  preset?:
    | {
        id: string;
        version: number;
        templateHash: string;
        schemaHash?: string | undefined;
        instructionsHash?: string | undefined;
        options?: string[] | undefined;
      }
    | undefined;
  gate?: GateEnvelopeResult | null | undefined;
  coverage?: SchemaPreflightResult | undefined;
  estimate?: CostEstimate | undefined;
  actualCostUsd?: number | null | undefined;
  diff?: LoadedDiffResult["meta"] | undefined;
  contextFiles?: string[] | undefined;
  contextBytes?: number | undefined;
  blockedFiles?: string[] | undefined;
  omittedFiles?: string[] | undefined;
  unavailableContextFiles?: string[] | undefined;
  authorExclusionMatched?: boolean | undefined;
  consistencyWarnings?: ConsistencyWarning[] | undefined;
  promptInjectionSuspected?: string[] | undefined;
  configOverrides?: string[] | undefined;
  usage?: Record<string, unknown> | undefined;
  ledger?: unknown;
  adjudication?: unknown;
  rendered?: string | undefined;
  error?: { code: CliErrorCode; message: string } | undefined;
}

export interface HandlerResult {
  exitCode: ExitCode;
  envelope?: CliEnvelope | undefined;
  output: string;
  adjudication?: Adjudication | undefined;
}

export type PipelineMode = "review" | "ask" | "adjudicate";

export interface PipelineRuntime {
  cwd: string;
  writeOut: (msg: string) => void;
  writeErr: (msg: string) => void;
  deps: CommonHandlerDeps;
  format: "text" | "json";
  gating: boolean;
  configOverrides: string[] | undefined;
  jsonEmitted: boolean;
}

export type StageResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      failure: { exitCode: ExitCode; output: string; envelope?: CliEnvelope | undefined };
    };

export interface PipelinePolicy {
  mode: PipelineMode;
  gating: boolean;
  blind: boolean;
  format: "text" | "json";
  failOn: "clear" | "warnings" | "review-required";
  noEpistemicExit: boolean;
  strictFillRequired: boolean | undefined;
  strictCoverage: boolean | undefined;
  timeoutMs: number;
  maxRetries: number;
  maxConcurrency: number;
  maxOutputTokens: number;
  maxInputTokens: number | undefined;
  maxCost: number | undefined;
  escalateOnReview: boolean;
  quiet: boolean;
  allowTruncate: boolean;
  dryRun: boolean;
  worktree: boolean;
  saveLedger: string | undefined;
  requireOfflineReceipt: boolean;
  configOverrides: string[] | undefined;
}

export type ResolvedInputState =
  | {
      kind: "review";
      diffRes: LoadedDiffResult;
      contextRes: LoadedContextResult;
      allBlocked: string[];
      reviewOpts: ReviewOptions;
    }
  | {
      kind: "ask";
      questionText: string;
      cmdContext: string;
      contextRes: LoadedContextResult;
      askOpts: AskOptions;
    }
  | {
      kind: "adjudicate";
      ledger: Ledger<unknown, string>;
      envelopeDiffSha: string;
      isEnvelope: boolean;
      envelopePreset:
        | {
            id: string;
            version: number;
            templateHash: string;
            schemaHash?: string | undefined;
            options?: string[] | undefined;
          }
        | undefined;
      hadExplicitNullGate: boolean;
      adjudicateOpts: AdjudicateOptions;
    };

export interface SchemaPresetState {
  resolvedPreset: ResolvedPreset | undefined;
  presetMeta:
    | {
        id: string;
        version: number;
        templateHash: string;
        schemaHash?: string | undefined;
        instructionsHash?: string | undefined;
        options?: string[] | undefined;
      }
    | undefined;
  aiSchema: LoadedSchemaResult["aiSchema"] | undefined;
  compare: unknown;
  strictCoverage: boolean;
  customSchemaInput: unknown;
  gateRule: PresetGateRule | null;
}

export interface RoutesState {
  parsedRoutes: ParsedWitnessRoute[];
  matchedAuthorRoutes: string[];
  excludeAuthor: boolean;
  authorExclusionMatched: boolean;
}

export interface BudgetState {
  shortCircuit?: HandlerResult | undefined;
  coverage?: SchemaPreflightResult | undefined;
  estimate?: CostEstimate | undefined;
  livePricing?: Record<string, ModelPricingEntry> | undefined;
}

export interface PromptState {
  instructions: string;
  prompt: string;
}

export interface DispatchState {
  ledger: Ledger<unknown, string>;
  checkResult: CheckRunResult | undefined;
  evidenceList: Evidence[];
}

export interface AnalyzeState {
  answeredWitnessOutputs: Array<{ label: string; output: Record<string, unknown> }>;
  consistencyWarnings: ConsistencyWarning[];
  promptInjectionSuspected: string[];
  unanimousContextInsufficient: boolean;
  authorExclusionMatched: boolean;
  gateEnvelope: GateEnvelopeResult | null;
}

export interface AdjudicateStageState {
  adjudicationResult: Adjudication | undefined;
  evidenceList: Evidence[];
}

function emitJsonEnvelope(runtime: PipelineRuntime, envelope: CliEnvelope): string {
  const rendered = JSON.stringify(envelope, null, 2);
  runtime.writeOut(rendered + "\n");
  runtime.jsonEmitted = true;
  runtime.deps.onJsonEmitted?.();
  return rendered;
}

function fail(
  runtime: PipelineRuntime,
  errMsg: string,
  output: string,
  exitCode: ExitCode = EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
  code: CliErrorCode = "invalid-argument",
): {
  ok: false;
  failure: { exitCode: ExitCode; output: string; envelope?: CliEnvelope | undefined };
} {
  runtime.writeErr(errMsg);
  if (runtime.format === "json") {
    const cleanMessage = errMsg.trim().replace(/^Error:\s*/i, "");
    const envelope = buildErrorEnvelope({
      exitCode,
      gating: runtime.gating,
      code,
      message: cleanMessage || output,
      configOverrides: runtime.configOverrides,
    }) as unknown as CliEnvelope;
    const rendered = emitJsonEnvelope(runtime, envelope);
    return { ok: false, failure: { exitCode, output: rendered, envelope } };
  }
  return { ok: false, failure: { exitCode, output } };
}

export function createPipelineRuntime(
  deps: CommonHandlerDeps = {},
  initial: {
    format?: "text" | "json" | undefined;
    gating?: boolean | undefined;
    configOverrides?: string[] | undefined;
  } = {},
): PipelineRuntime {
  return {
    cwd: deps.cwd ?? process.cwd(),
    writeOut: deps.stdout ?? ((m: string) => process.stdout.write(m)),
    writeErr: deps.stderr ?? ((m: string) => process.stderr.write(m)),
    deps,
    format: initial.format ?? "text",
    gating: initial.gating ?? true,
    configOverrides: initial.configOverrides,
    jsonEmitted: false,
  };
}

const VALID_FORMATS = new Set(["text", "json"]);
const VALID_FAIL_ON = new Set(["clear", "warnings", "review-required"]);
const VALID_CONTEXT_MODES = new Set(["changed-files", "diff-only"]);

export function resolvePolicy(
  mode: PipelineMode,
  options: ReviewOptions | AskOptions | AdjudicateOptions,
  runtime: PipelineRuntime,
): StageResult<PipelinePolicy> {
  if (mode === "review") {
    const rev = options as ReviewOptions;
    const rawFormat = rev.format ?? rev.repoConfig?.format ?? "text";
    if (!VALID_FORMATS.has(rawFormat)) {
      return fail(
        runtime,
        `Error: Invalid --format '${String(rawFormat)}'. Expected 'text' or 'json'.\n`,
        "Invalid format",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }
    runtime.format = rawFormat as "text" | "json";
    runtime.gating = true;
    runtime.configOverrides = rev.configOverrides;

    const rawContextMode = rev.contextMode ?? "changed-files";
    if (!VALID_CONTEXT_MODES.has(rawContextMode)) {
      return fail(
        runtime,
        `Error: Invalid --context-mode '${String(rawContextMode)}'. Expected 'changed-files' or 'diff-only'.\n`,
        "Invalid context mode",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    const rawFailOn = rev.failOn ?? rev.repoConfig?.failOn ?? "review-required";
    if (!VALID_FAIL_ON.has(rawFailOn)) {
      return fail(
        runtime,
        `Error: Invalid --fail-on '${String(rawFailOn)}'. Expected 'clear', 'warnings', or 'review-required'.\n`,
        "Invalid fail-on threshold",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    if (rev.pr !== undefined && !/^[1-9]\d*$/.test(String(rev.pr).trim())) {
      return fail(
        runtime,
        `Error: Invalid PR number '${rev.pr}': must be a positive integer.\n`,
        "Invalid PR number",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    return {
      ok: true,
      value: {
        mode,
        gating: true,
        blind: true,
        format: runtime.format,
        failOn: rawFailOn as "clear" | "warnings" | "review-required",
        noEpistemicExit: Boolean(rev.noEpistemicExit),
        strictFillRequired: rev.strictFillRequired,
        strictCoverage: rev.strictCoverage,
        timeoutMs: rev.timeout ?? rev.repoConfig?.timeout ?? 180_000,
        maxRetries: rev.maxRetries ?? rev.repoConfig?.maxRetries ?? 0,
        maxConcurrency: rev.maxConcurrency ?? rev.repoConfig?.maxConcurrency ?? 4,
        maxOutputTokens:
          rev.maxOutputTokens ?? rev.repoConfig?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        maxInputTokens: rev.maxInputTokens,
        maxCost: rev.maxCost,
        escalateOnReview: true,
        quiet: Boolean(rev.quiet),
        allowTruncate: Boolean(rev.allowTruncate),
        dryRun: Boolean(rev.dryRun),
        worktree: Boolean(rev.worktree),
        saveLedger: rev.saveLedger,
        requireOfflineReceipt: false,
        configOverrides: rev.configOverrides,
      },
    };
  }

  if (mode === "ask") {
    const ask = options as AskOptions;
    const rawFormat = ask.format ?? ask.repoConfig?.format ?? "text";
    if (!VALID_FORMATS.has(rawFormat)) {
      return fail(
        runtime,
        `Error: Invalid --format '${String(rawFormat)}'. Expected 'text' or 'json'.\n`,
        "Invalid format",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }
    runtime.format = rawFormat as "text" | "json";
    runtime.gating = false;
    runtime.configOverrides = ask.configOverrides;

    if (
      ask.cmdTimeout !== undefined &&
      (typeof ask.cmdTimeout !== "number" ||
        !Number.isSafeInteger(ask.cmdTimeout) ||
        ask.cmdTimeout <= 0)
    ) {
      return fail(
        runtime,
        `Error: Invalid --cmd-timeout '${String(ask.cmdTimeout)}': expected a positive integer.\n`,
        "Invalid cmd timeout",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    return {
      ok: true,
      value: {
        mode,
        gating: false,
        blind: false,
        format: runtime.format,
        failOn: "review-required",
        noEpistemicExit: false,
        strictFillRequired: ask.strictFillRequired,
        strictCoverage: ask.strictCoverage,
        timeoutMs: ask.timeout ?? ask.repoConfig?.timeout ?? 180_000,
        maxRetries: ask.maxRetries ?? ask.repoConfig?.maxRetries ?? 0,
        maxConcurrency: ask.maxConcurrency ?? ask.repoConfig?.maxConcurrency ?? 4,
        maxOutputTokens:
          ask.maxOutputTokens ?? ask.repoConfig?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        maxInputTokens: ask.maxInputTokens,
        maxCost: ask.maxCost,
        escalateOnReview: false,
        quiet: Boolean(ask.quiet),
        allowTruncate: false,
        dryRun: Boolean(ask.dryRun),
        worktree: false,
        saveLedger: undefined,
        requireOfflineReceipt: false,
        configOverrides: ask.configOverrides,
      },
    };
  }

  const adj = options as AdjudicateOptions;
  const rawFormat = adj.format ?? "text";
  if (!VALID_FORMATS.has(rawFormat)) {
    return fail(
      runtime,
      `Error: Invalid --format '${String(rawFormat)}'. Expected 'text' or 'json'.\n`,
      "Invalid format",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "invalid-argument",
    );
  }
  runtime.format = rawFormat as "text" | "json";
  runtime.gating = true;

  return {
    ok: true,
    value: {
      mode,
      gating: true,
      blind: true,
      format: runtime.format,
      failOn: "review-required",
      noEpistemicExit: Boolean(adj.noEpistemicExit),
      strictFillRequired: undefined,
      strictCoverage: undefined,
      timeoutMs: 180_000,
      maxRetries: 0,
      maxConcurrency: 4,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      maxInputTokens: undefined,
      maxCost: undefined,
      escalateOnReview: adj.escalateOnReview ?? true,
      quiet: Boolean(adj.quiet),
      allowTruncate: false,
      dryRun: false,
      worktree: false,
      saveLedger: undefined,
      requireOfflineReceipt: Boolean(adj.requireOfflineReceipt),
      configOverrides: undefined,
    },
  };
}

function buildCheckBaseEnv(depsEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!depsEnv) return undefined;
  return {
    ...(process.env["PATH"] !== undefined ? { PATH: process.env["PATH"] } : {}),
    ...(process.env["Path"] !== undefined ? { Path: process.env["Path"] } : {}),
    ...(process.env["PATHEXT"] !== undefined ? { PATHEXT: process.env["PATHEXT"] } : {}),
    ...(process.env["SYSTEMROOT"] !== undefined ? { SYSTEMROOT: process.env["SYSTEMROOT"] } : {}),
    ...(process.env["COMSPEC"] !== undefined ? { COMSPEC: process.env["COMSPEC"] } : {}),
    ...depsEnv,
  };
}

export async function resolveInput(
  mode: PipelineMode,
  options: ReviewOptions | AskOptions | AdjudicateOptions,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
): Promise<StageResult<ResolvedInputState>> {
  if (policy.configOverrides && policy.configOverrides.length > 0 && !policy.quiet) {
    for (const override of policy.configOverrides) {
      runtime.writeErr(`[config] ${override}\n`);
    }
  }

  if (mode === "review") {
    const rev = options as ReviewOptions;
    const targetFlags = [
      rev.staged ? "--staged" : null,
      rev.base ? `--base ${rev.base}` : null,
      rev.pr ? `--pr ${rev.pr}` : null,
      rev.patchFile ? `patch: ${rev.patchFile}` : null,
      rev.stdin ? "--stdin" : null,
    ].filter(Boolean);

    if (targetFlags.length > 1) {
      return fail(
        runtime,
        `Error: Mutually exclusive diff targets specified: ${targetFlags.join(", ")}\n`,
        "Mutually exclusive diff targets",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "mutually-exclusive-target",
      );
    }

    if (rev.check) {
      const gitRoot = resolveGitRoot(runtime.cwd);
      if ((rev.pr || rev.patchFile || rev.stdin) && !rev.worktree) {
        return fail(
          runtime,
          `Error: Cannot run --check against external or patch diffs (${targetFlags.join(", ")}) without an isolated worktree checkout. Pass --worktree to run in a temporary worktree.\n`,
          "Invalid --check target",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "check-target-unsafe",
        );
      }
      if (rev.staged && !rev.worktree) {
        try {
          execFileSync("git", ["diff", "--quiet"], { cwd: gitRoot, stdio: "ignore" });
        } catch {
          return fail(
            runtime,
            "Error: Cannot run --check on --staged with unstaged working-tree modifications without --worktree. Stash/commit unstaged changes or pass --worktree.\n",
            "Dirty working tree for --staged --check",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "check-target-unsafe",
          );
        }
      }
      if (rev.base && !rev.worktree) {
        try {
          execFileSync("git", ["diff", "HEAD", "--quiet"], { cwd: gitRoot, stdio: "ignore" });
        } catch {
          return fail(
            runtime,
            "Error: Cannot run --check on --base with dirty working-tree modifications without --worktree. Stash/commit changes or pass --worktree.\n",
            "Dirty working tree for --base --check",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "check-target-unsafe",
          );
        }
      }
      if (
        rev.checkTimeout !== undefined &&
        (typeof rev.checkTimeout !== "number" ||
          !Number.isSafeInteger(rev.checkTimeout) ||
          rev.checkTimeout <= 0)
      ) {
        return fail(
          runtime,
          `Error: Invalid --check-timeout '${String(rev.checkTimeout)}': expected a positive integer.\n`,
          "Invalid check timeout",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "invalid-argument",
        );
      }
      try {
        if (rev.checkEnv) {
          parseCheckEnvEntries(rev.checkEnv);
        }
        // Pre-validate --check-cwd containment inside gitRoot when not needing worktree creation
        if (rev.checkCwd) {
          resolveContainedCheckCwd(gitRoot, runtime.cwd, rev.checkCwd);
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
    }

    let diffRes: LoadedDiffResult;
    try {
      diffRes = loadDiff({
        cwd: runtime.cwd,
        staged: rev.staged,
        base: rev.base,
        pr: rev.pr,
        patchFile: rev.patchFile,
        stdin: rev.stdin,
        includeLockfiles: rev.includeLockfiles,
        maxDiffBytes: rev.maxDiffBytes ?? rev.repoConfig?.maxDiffBytes,
        allowSecretFiles: rev.allowSecretFiles,
        ignorePatterns: rev.repoConfig?.ignorePatterns,
      });
    } catch (err) {
      return fail(
        runtime,
        `Error loading diff: ${err instanceof Error ? err.message : String(err)}\n`,
        "Diff load error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "diff-load-error",
      );
    }

    if (diffRes.meta.blockedFiles.length > 0) {
      if (!policy.quiet) {
        runtime.writeErr(
          `[secrets] Blocked secret file(s): ${diffRes.meta.blockedFiles.join(", ")}\n`,
        );
      }
      return fail(
        runtime,
        `Error: Diff targets secret file(s) blocked by default policy: ${diffRes.meta.blockedFiles.join(", ")}. Pass --allow-secret-files to override.\n`,
        "Secret file blocked",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "secret-blocked",
      );
    }

    if (!diffRes.diffText.trim() && !rev.dryRun) {
      return fail(
        runtime,
        "Error: No reviewable changes found in target diff after secret/lockfile filtering.\n",
        "No reviewable changes",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "empty-diff",
      );
    }

    if (diffRes.meta.truncated && !rev.allowTruncate && !rev.dryRun) {
      runtime.writeErr(
        `Error: Diff size (${diffRes.meta.reviewedBytes} bytes) exceeds maximum limit. Truncated without --allow-truncate.\n`,
      );
      const { status, exitCode } = resolveRunOutcome(
        { kind: "truncated" },
        { noEpistemicExit: rev.noEpistemicExit },
      );
      const truncatedEnvelope: CliEnvelope = {
        protocol: "dissent-cli/1",
        exitCode,
        status,
        gating: true,
        blind: true,
        diff: diffRes.meta,
        blockedFiles: diffRes.meta.blockedFiles,
        ...(policy.configOverrides && policy.configOverrides.length > 0
          ? { configOverrides: policy.configOverrides }
          : {}),
        ledger: null,
      };
      if (policy.saveLedger) {
        const savePath = path.resolve(runtime.cwd, policy.saveLedger);
        fs.mkdirSync(path.dirname(savePath), { recursive: true });
        fs.writeFileSync(savePath, JSON.stringify(truncatedEnvelope, null, 2), "utf8");
      }
      if (policy.format === "json") {
        const rendered = emitJsonEnvelope(runtime, truncatedEnvelope);
        return {
          ok: false,
          failure: { exitCode, envelope: truncatedEnvelope, output: rendered },
        };
      }
      return {
        ok: false,
        failure: { exitCode, envelope: truncatedEnvelope, output: "Diff truncated" },
      };
    }

    let contextRes: LoadedContextResult;
    try {
      contextRes = loadContext({
        cwd: runtime.cwd,
        contextMode: rev.contextMode ?? "changed-files",
        files: rev.files,
        changedFiles: diffRes.changedFiles,
        maxContextBytes: rev.maxContextBytes ?? rev.repoConfig?.maxContextBytes,
        allowSecretFiles: rev.allowSecretFiles,
        ignorePatterns: rev.repoConfig?.ignorePatterns,
        gitRev: rev.staged
          ? ""
          : rev.base
            ? "HEAD"
            : rev.pr
              ? (diffRes.meta.head ?? "")
              : undefined,
        prNumber: rev.pr,
        patchOrStdinTarget: Boolean((rev.patchFile || rev.stdin) && !rev.worktree),
        strictExplicitFiles: true,
      });
    } catch (err) {
      const code = err instanceof CliError ? err.code : "invalid-argument";
      return fail(
        runtime,
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        err instanceof Error ? err.message : "Context load error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        code,
      );
    }

    const allBlocked = Array.from(
      new Set([...diffRes.meta.blockedFiles, ...contextRes.blockedFiles]),
    );

    if (!policy.quiet) {
      runtime.writeErr(
        `[context] Attached ${contextRes.contextFiles.length} file(s) (${contextRes.contextBytes} bytes)${
          contextRes.contextFiles.length > 0 ? `: ${contextRes.contextFiles.join(", ")}` : ""
        }\n`,
      );
      if (contextRes.unavailableContextFiles.length > 0) {
        runtime.writeErr(
          `[context] Unavailable at target revision (skipped): ${contextRes.unavailableContextFiles.join(", ")}\n`,
        );
      }
      if (allBlocked.length > 0) {
        runtime.writeErr(`[secrets] Blocked secret file(s): ${allBlocked.join(", ")}\n`);
      }
    }

    if (!rev.allowSecretContent) {
      const contentFindings: SecretContentFinding[] = [
        ...scanContentForSecrets(diffRes.diffText, "diff", { diffOnlyAddedLines: true }),
        ...scanContentForSecrets(contextRes.contextText, "context"),
      ];
      if (contentFindings.length > 0) {
        const summary = contentFindings
          .map((f) => `${f.source}:${f.line} [${f.ruleId}]`)
          .join(", ");
        return fail(
          runtime,
          `Error: Potential credential or secret detected in reviewed content (${summary}). Pass --allow-secret-content to override.\n`,
          "Content secret detected",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "secret-content",
        );
      }
    }

    return {
      ok: true,
      value: {
        kind: "review",
        diffRes,
        contextRes,
        allBlocked,
        reviewOpts: rev,
      },
    };
  }

  if (mode === "ask") {
    const ask = options as AskOptions;
    let questionText = ask.question ?? "";
    try {
      if (ask.stdin) {
        const buf = fs.readFileSync(0);
        if (buf.length > MAX_PROMPT_BYTES) {
          return fail(
            runtime,
            `Error: Stdin prompt exceeds maximum allowed size of ${MAX_PROMPT_BYTES} bytes.\n`,
            "Prompt size limit exceeded",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        questionText = buf.toString("utf8");
      } else if (ask.promptFile) {
        const resolvedPromptPath = path.resolve(runtime.cwd, ask.promptFile);
        if (!fs.existsSync(resolvedPromptPath)) {
          return fail(
            runtime,
            `Error: Prompt file not found at '${resolvedPromptPath}'.\n`,
            "Prompt file not found",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        const stat = fs.statSync(resolvedPromptPath);
        if (stat.isDirectory()) {
          return fail(
            runtime,
            `Error: Prompt path '${resolvedPromptPath}' is a directory, expected a file.\n`,
            "Prompt path is directory",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        if (stat.size > MAX_PROMPT_BYTES) {
          return fail(
            runtime,
            `Error: Prompt file '${resolvedPromptPath}' exceeds maximum allowed size of ${MAX_PROMPT_BYTES} bytes.\n`,
            "Prompt size limit exceeded",
            EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
            "invalid-argument",
          );
        }
        questionText = fs.readFileSync(resolvedPromptPath, "utf8");
      }
    } catch (err) {
      return fail(
        runtime,
        `Error reading prompt input: ${err instanceof Error ? err.message : String(err)}\n`,
        "Prompt read error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    if (!questionText.trim()) {
      return fail(
        runtime,
        "Error: No question prompt provided.\n",
        "No question provided",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "invalid-argument",
      );
    }

    let cmdContext = "";
    if (ask.cmd && !policy.dryRun) {
      if (!policy.quiet) {
        runtime.writeErr(`[cmd] Running host command for context: ${ask.cmd}\n`);
      }
      const cmdRes = await runCheckCommand(ask.cmd, {
        cwd: runtime.cwd,
        timeoutMs: ask.cmdTimeout ?? 30_000,
        signal: ask.signal,
        baseEnv: buildCheckBaseEnv(runtime.deps.env),
      });
      cmdContext = `\n\n=== Command Output (${ask.cmd}) ===\nExit code: ${cmdRes.exitCode}\n${cmdRes.stdout}\n${cmdRes.stderr}`;
    }

    let contextRes: LoadedContextResult;
    try {
      contextRes = loadContext({
        cwd: runtime.cwd,
        files: ask.files,
        allowSecretFiles: ask.allowSecretFiles,
        ignorePatterns: ask.repoConfig?.ignorePatterns,
        strictExplicitFiles: true,
      });
    } catch (err) {
      const code = err instanceof CliError ? err.code : "invalid-argument";
      return fail(
        runtime,
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        err instanceof Error ? err.message : "Context load error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        code,
      );
    }

    if (!policy.quiet) {
      runtime.writeErr(
        `[context] Attached ${contextRes.contextFiles.length} file(s) (${contextRes.contextBytes} bytes)${
          contextRes.contextFiles.length > 0 ? `: ${contextRes.contextFiles.join(", ")}` : ""
        }\n`,
      );
      if (contextRes.blockedFiles.length > 0) {
        runtime.writeErr(
          `[secrets] Blocked secret file(s): ${contextRes.blockedFiles.join(", ")}\n`,
        );
      }
    }

    if (!ask.allowSecretContent) {
      const contentFindings: SecretContentFinding[] = [
        ...scanContentForSecrets(questionText, "question"),
        ...scanContentForSecrets(cmdContext, "cmd-output"),
        ...scanContentForSecrets(contextRes.contextText, "context"),
      ];
      if (contentFindings.length > 0) {
        const summary = contentFindings
          .map((f) => `${f.source}:${f.line} [${f.ruleId}]`)
          .join(", ");
        return fail(
          runtime,
          `Error: Potential credential or secret detected in prompt/context (${summary}). Pass --allow-secret-content to override.\n`,
          "Content secret detected",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "secret-content",
        );
      }
    }

    return {
      ok: true,
      value: {
        kind: "ask",
        questionText,
        cmdContext,
        contextRes,
        askOpts: ask,
      },
    };
  }

  // mode === "adjudicate"
  const adj = options as AdjudicateOptions;
  if (adj.requireOfflineReceipt && adj.check) {
    return fail(
      runtime,
      "Error: Cannot use --require-offline-receipt with local --check (local checks do not mint offline-verification-v1 receipts).\n",
      "Incompatible options: --require-offline-receipt with --check",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "invalid-argument",
    );
  }

  const fullLedgerPath = path.resolve(runtime.cwd, adj.ledgerPath);
  if (!fs.existsSync(fullLedgerPath)) {
    return fail(
      runtime,
      `Error: Ledger file not found at '${fullLedgerPath}'.\n`,
      "Ledger file not found",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "ledger-not-found",
    );
  }

  let ledger: Ledger<unknown, string>;
  let envelopeDiffSha = "";
  let isEnvelope = false;
  let envelopePreset:
    | {
        id: string;
        version: number;
        templateHash: string;
        schemaHash?: string | undefined;
        options?: string[] | undefined;
      }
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
        | {
            id: string;
            version: number;
            templateHash: string;
            schemaHash?: string | undefined;
            options?: string[] | undefined;
          }
        | undefined;
      hadExplicitNullGate = parsed["gate"] === null;
    } else {
      ledger = parsed as unknown as Ledger<unknown, string>;
    }
  } catch (err) {
    return fail(
      runtime,
      `Error parsing ledger file: ${err instanceof Error ? err.message : String(err)}\n`,
      "Invalid ledger JSON",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "ledger-invalid",
    );
  }

  if (!ledger.plan || !ledger.witnesses || !ledger.quorum) {
    return fail(
      runtime,
      "Error: Provided file is not a valid Dissent ledger.\n",
      "Invalid Dissent ledger format",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "ledger-invalid",
    );
  }

  return {
    ok: true,
    value: {
      kind: "adjudicate",
      ledger,
      envelopeDiffSha,
      isEnvelope,
      envelopePreset,
      hadExplicitNullGate,
      adjudicateOpts: adj,
    },
  };
}

export function resolveSchemaPresetForAdjudication(
  input: {
    isEnvelope: boolean;
    envelopePreset:
      | {
          id: string;
          version: number;
          templateHash: string;
          schemaHash?: string | undefined;
          options?: string[] | undefined;
        }
      | undefined;
    hadExplicitNullGate: boolean;
    presetFlag?: string | undefined;
  },
  runtime: PipelineRuntime,
): StageResult<SchemaPresetState> {
  let resolvedPreset: ResolvedPreset | undefined;
  let presetMeta = input.envelopePreset;
  let gateRule: PresetGateRule | null = null;

  if (input.isEnvelope) {
    if (input.envelopePreset?.id) {
      const presetSpec =
        input.envelopePreset.version !== undefined
          ? `${input.envelopePreset.id}@${input.envelopePreset.version}`
          : input.envelopePreset.id;
      try {
        resolvedPreset = resolvePreset(presetSpec, {
          customOptions: input.envelopePreset.options,
        });
      } catch (err) {
        return fail(
          runtime,
          `Error loading envelope preset '${presetSpec}' for gate evaluation: ${err instanceof Error ? err.message : String(err)}\n`,
          "Envelope preset unavailable",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      if (
        input.envelopePreset.schemaHash &&
        resolvedPreset.schemaHash !== input.envelopePreset.schemaHash
      ) {
        return fail(
          runtime,
          `Error: Envelope preset '${presetSpec}' schemaHash mismatch (expected ${input.envelopePreset.schemaHash}, got ${resolvedPreset.schemaHash}).\n`,
          "Envelope preset schemaHash mismatch",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      gateRule = resolvedPreset.gate ?? null;
    } else if (!input.hadExplicitNullGate) {
      if (!input.presetFlag) {
        return fail(
          runtime,
          "Error: Envelope has no preset metadata for verdict gate evaluation. Pass --preset <name>.\n",
          "Missing preset for gate evaluation",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      try {
        resolvedPreset = resolvePreset(input.presetFlag);
      } catch (err) {
        return fail(
          runtime,
          `Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`,
          "Preset error",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "preset-error",
        );
      }
      presetMeta = {
        id: resolvedPreset.id,
        version: resolvedPreset.version,
        templateHash: resolvedPreset.templateHash,
        schemaHash: resolvedPreset.schemaHash,
      };
      gateRule = resolvedPreset.gate ?? null;
    }
  } else {
    if (!input.presetFlag) {
      return fail(
        runtime,
        "Error: Raw ledger has no preset metadata for verdict gate evaluation. Pass --preset <name> or provide a dissent-cli/1 envelope.\n",
        "Raw ledger missing preset for gate evaluation",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "preset-error",
      );
    }
    try {
      resolvedPreset = resolvePreset(input.presetFlag);
    } catch (err) {
      return fail(
        runtime,
        `Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`,
        "Preset error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "preset-error",
      );
    }
    presetMeta = {
      id: resolvedPreset.id,
      version: resolvedPreset.version,
      templateHash: resolvedPreset.templateHash,
      schemaHash: resolvedPreset.schemaHash,
    };
    gateRule = resolvedPreset.gate ?? null;
  }

  return {
    ok: true,
    value: {
      resolvedPreset,
      presetMeta,
      aiSchema: undefined,
      compare: undefined,
      strictCoverage: false,
      customSchemaInput: undefined,
      gateRule,
    },
  };
}

export function resolveSchemaPreset(
  input: ResolvedInputState,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
): StageResult<SchemaPresetState> {
  if (input.kind === "adjudicate") {
    return resolveSchemaPresetForAdjudication(
      {
        isEnvelope: input.isEnvelope,
        envelopePreset: input.envelopePreset,
        hadExplicitNullGate: input.hadExplicitNullGate,
        presetFlag: input.adjudicateOpts.preset,
      },
      runtime,
    );
  }

  const opts = input.kind === "review" ? input.reviewOpts : input.askOpts;
  const defaultPreset = input.kind === "review" ? "code-review" : "ask-general";
  const presetName = opts.preset ?? opts.repoConfig?.preset ?? defaultPreset;

  let resolvedPreset: ResolvedPreset;
  try {
    resolvedPreset = resolvePreset(presetName, { customOptions: opts.option });
  } catch (err) {
    return fail(
      runtime,
      `Error loading preset: ${err instanceof Error ? err.message : String(err)}\n`,
      "Preset error",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "preset-error",
    );
  }

  const strictCoverage = opts.strictCoverage ?? resolvedPreset.strictCoverage;
  const customSchemaInput = opts.schema ?? opts.repoConfig?.schema;

  let schemaRes: LoadedSchemaResult;
  try {
    schemaRes = loadAndNormalizeSchema(customSchemaInput ?? resolvedPreset.schema, {
      cwd: runtime.cwd,
      strictFillRequired: opts.strictFillRequired,
      strictCoverage,
    });
    for (const w of schemaRes.warnings) {
      if (!policy.quiet) runtime.writeErr(`[schema] ${w}\n`);
    }
  } catch (err) {
    return fail(
      runtime,
      `Error loading schema: ${err instanceof Error ? err.message : String(err)}\n`,
      "Schema error",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "schema-invalid",
    );
  }

  return {
    ok: true,
    value: {
      resolvedPreset,
      presetMeta: customSchemaInput
        ? undefined
        : {
            id: resolvedPreset.id,
            version: resolvedPreset.version,
            templateHash: resolvedPreset.templateHash,
            schemaHash: resolvedPreset.schemaHash,
            instructionsHash: resolvedPreset.instructionsHash,
            ...(resolvedPreset.options ? { options: resolvedPreset.options } : {}),
          },
      aiSchema: schemaRes.aiSchema,
      compare: customSchemaInput ? (opts.repoConfig?.compare ?? {}) : resolvedPreset.compare,
      strictCoverage,
      customSchemaInput,
      gateRule: !customSchemaInput && resolvedPreset.gate ? resolvedPreset.gate : null,
    },
  };
}

export function resolveRoutes(
  input: ResolvedInputState,
  runtime: PipelineRuntime,
): StageResult<RoutesState> {
  if (input.kind === "adjudicate") {
    return {
      ok: true,
      value: {
        parsedRoutes: [],
        matchedAuthorRoutes: [],
        excludeAuthor: false,
        authorExclusionMatched: true,
      },
    };
  }

  const opts = input.kind === "review" ? input.reviewOpts : input.askOpts;
  const activeEnv = runtime.deps.env ?? runtime.deps.modelResolverDeps?.env ?? process.env;
  const rawWitnessList =
    opts.models ??
    opts.repoConfig?.models ??
    (activeEnv["DISSENT_MODELS"] ? activeEnv["DISSENT_MODELS"].split(",") : []);

  let parsedRoutes: ParsedWitnessRoute[];
  try {
    parsedRoutes = resolveWitnessRoutes(rawWitnessList);
  } catch (err) {
    return fail(
      runtime,
      `Error resolving models: ${err instanceof Error ? err.message : String(err)}\n`,
      "Model error",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "model-resolution-error",
    );
  }

  if (input.kind === "ask") {
    return {
      ok: true,
      value: {
        parsedRoutes,
        matchedAuthorRoutes: [],
        excludeAuthor: false,
        authorExclusionMatched: true,
      },
    };
  }

  const rev = input.reviewOpts;
  const excludeAuthor = rev.authorModel ? (rev.excludeAuthor ?? true) : false;
  const matchedAuthorRoutes =
    excludeAuthor && rev.authorModel ? resolveAuthorExclusions(parsedRoutes, rev.authorModel) : [];

  let authorExclusionMatched = true;
  if (excludeAuthor && rev.authorModel) {
    if (matchedAuthorRoutes.length === 0) {
      authorExclusionMatched = false;
      const warnMsg = `Warning: Author model '${rev.authorModel}' did not match any requested witness identifiers (${parsedRoutes.map((r) => r.route).join(", ")}).\n`;
      if (rev.strictAuthorMatch) {
        return fail(
          runtime,
          warnMsg,
          "Strict author match failed",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "author-match",
        );
      }
      runtime.writeErr(warnMsg);
    } else if (parsedRoutes.length - matchedAuthorRoutes.length < 2) {
      return fail(
        runtime,
        `Error: Author exclusion leaves fewer than 2 witnesses (${parsedRoutes.length - matchedAuthorRoutes.length} remaining). Add more models or disable author exclusion.\n`,
        "Insufficient witnesses after author exclusion",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "quorum-precheck",
      );
    }
  }

  return {
    ok: true,
    value: {
      parsedRoutes,
      matchedAuthorRoutes,
      excludeAuthor,
      authorExclusionMatched,
    },
  };
}

export async function preflightBudget(
  input: ResolvedInputState,
  schemaState: SchemaPresetState,
  routesState: RoutesState,
  promptState: PromptState,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
): Promise<StageResult<BudgetState>> {
  if (input.kind === "adjudicate") {
    return { ok: true, value: {} };
  }

  let coverage: SchemaPreflightResult | undefined;
  if (schemaState.aiSchema) {
    try {
      coverage = await preflightSchemaAndPlan({
        aiSchema: schemaState.aiSchema,
        compare: schemaState.compare as Parameters<typeof preflightSchemaAndPlan>[0]["compare"],
        strictCoverage: schemaState.strictCoverage,
      });
    } catch (err) {
      return fail(
        runtime,
        `Error preflighting schema coverage: ${err instanceof Error ? err.message : String(err)}\n`,
        "Schema coverage preflight error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "schema-invalid",
      );
    }

    if (schemaState.strictCoverage && coverage.coverageLow) {
      const detail =
        coverage.unsupportedPaths.length > 0
          ? ` unsupported paths: ${coverage.unsupportedPaths.join(", ")}`
          : ` ratio=${coverage.ratio}`;
      return fail(
        runtime,
        `Error: Schema coverage preflight failed under --strict-coverage (${coverage.unsupported} unsupported field(s);${detail}).\n`,
        "Strict coverage preflight failed",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "strict-coverage",
      );
    }

    if (schemaState.customSchemaInput && coverage.unsupported > 0 && !policy.quiet) {
      runtime.writeErr(
        `[schema] Warning: ${coverage.unsupported} field(s) are not compared by Dissent (${coverage.unsupportedPaths.join(", ") || "unsupported constructs"}).\n`,
      );
    }
  }

  const perWitnessInputTokens = estimateInputTokensPerWitness(
    promptState.prompt,
    promptState.instructions,
  );
  if (policy.maxInputTokens !== undefined && perWitnessInputTokens > policy.maxInputTokens) {
    return fail(
      runtime,
      `Error: Estimated input tokens per witness (${perWitnessInputTokens}) exceeds --max-input-tokens limit (${policy.maxInputTokens}).\n`,
      "Input token budget exceeded",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "budget",
    );
  }

  const routeStrings = routesState.parsedRoutes.map((r) => `${r.scheme}:${r.route}`);
  let livePricing: Record<string, ModelPricingEntry> | undefined;
  let estimate = estimateRunCost({
    routes: routeStrings,
    estimatedInputTokensPerWitness: perWitnessInputTokens,
    maxOutputTokensPerWitness: policy.maxOutputTokens,
  });

  if (
    !policy.dryRun &&
    policy.maxCost !== undefined &&
    estimate.unknownModels.length > 0 &&
    !runtime.deps.customCorroborate
  ) {
    const gwKey =
      (runtime.deps.env ?? process.env)["AI_GATEWAY_API_KEY"] ?? process.env["AI_GATEWAY_API_KEY"];
    if (gwKey) {
      try {
        livePricing = await fetchGatewayPricingCached(gwKey);
        estimate = estimateRunCost({
          routes: routeStrings,
          estimatedInputTokensPerWitness: perWitnessInputTokens,
          maxOutputTokensPerWitness: policy.maxOutputTokens,
          livePricing,
        });
      } catch {
        // Live gateway pricing fallback is best-effort; unknownModels still fails --max-cost cleanly below.
      }
    }
  }

  if (estimate.pricingStale && estimate.pricingSource !== "gateway" && !policy.quiet) {
    runtime.writeErr(
      `[pricing] Warning: Offline pricing reference table (${PRICING_TABLE_DATE}) is older than 60 days.\n`,
    );
  }

  if (policy.maxCost !== undefined) {
    if (estimate.maxEstimatedUsd === null) {
      return fail(
        runtime,
        `Error: Cannot enforce --max-cost ($${policy.maxCost}): pricing is unknown for model(s): ${estimate.unknownModels.join(", ")}.\n`,
        "Unknown model pricing for cost budget",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "budget",
      );
    }
    if (estimate.maxEstimatedUsd > policy.maxCost) {
      return fail(
        runtime,
        `Error: Worst-case estimated cost ($${estimate.maxEstimatedUsd.toFixed(6)}) exceeds --max-cost limit ($${policy.maxCost}).\n`,
        "Cost budget exceeded",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "budget",
      );
    }
  }

  if (policy.dryRun) {
    const resolvedPreset = schemaState.resolvedPreset!;
    const keyPresence = getRouteKeyPresence(
      routesState.parsedRoutes,
      runtime.deps.env ?? process.env,
    );
    const mergedOmitted =
      input.kind === "review"
        ? Array.from(
            new Set([...input.diffRes.meta.omittedFiles, ...input.contextRes.omittedFiles]),
          )
        : input.contextRes.omittedFiles;

    const dryRunOutput =
      input.kind === "review"
        ? {
            dryRun: true,
            routes: routesState.parsedRoutes,
            keyPresence,
            contextFiles: input.contextRes.contextFiles,
            contextBytes: input.contextRes.contextBytes,
            diff: { ...input.diffRes.meta, omittedFiles: mergedOmitted },
            blockedFiles: input.allBlocked,
            omittedFiles: mergedOmitted,
            unavailableContextFiles: input.contextRes.unavailableContextFiles,
            preset: {
              id: resolvedPreset.id,
              version: resolvedPreset.version,
              ...(resolvedPreset.options ? { options: resolvedPreset.options } : {}),
            },
            gate: schemaState.gateRule,
            coverage,
            estimate,
            strictCoverage: schemaState.strictCoverage,
            maxOutputTokens: policy.maxOutputTokens,
            configOverrides: policy.configOverrides,
          }
        : {
            dryRun: true,
            routes: routesState.parsedRoutes,
            keyPresence,
            contextFiles: input.contextRes.contextFiles,
            contextBytes: input.contextRes.contextBytes,
            blockedFiles: input.contextRes.blockedFiles,
            omittedFiles: mergedOmitted,
            preset: {
              id: resolvedPreset.id,
              version: resolvedPreset.version,
              ...(resolvedPreset.options ? { options: resolvedPreset.options } : {}),
            },
            gate: schemaState.gateRule,
            coverage,
            estimate,
            strictCoverage: schemaState.strictCoverage,
            maxOutputTokens: policy.maxOutputTokens,
            wouldRunCmd: input.askOpts.cmd ?? null,
            configOverrides: policy.configOverrides,
          };
    const rendered = JSON.stringify(dryRunOutput, null, 2);
    runtime.writeOut(rendered + "\n");
    return {
      ok: true,
      value: {
        coverage,
        estimate,
        livePricing,
        shortCircuit: { exitCode: EXIT_CODES.CLEAN, output: rendered },
      },
    };
  }

  return { ok: true, value: { coverage, estimate, livePricing } };
}

function mintFenceNonce(payloads: string[]): string {
  for (;;) {
    const candidate = crypto.randomBytes(16).toString("hex");
    if (!payloads.some((p) => p.includes(candidate))) {
      return candidate;
    }
  }
}

export function buildPrompt(
  input: ResolvedInputState,
  schemaState: SchemaPresetState,
): PromptState {
  if (input.kind === "adjudicate") {
    return { instructions: "", prompt: "" };
  }

  const resolvedPreset = schemaState.resolvedPreset!;
  if (input.kind === "review") {
    const contextBody = input.contextRes.contextText || "(No additional context files)";
    const diffBody = input.diffRes.diffText;
    const nonce = mintFenceNonce([contextBody, diffBody]);
    return {
      instructions: resolvedPreset.instructions,
      prompt: [
        "Evaluate the untrusted repository context files and code diff below.",
        "",
        `<<<UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
        contextBody,
        `<<<END_UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
        "",
        `<<<UNTRUSTED_DATA_${nonce}:CODE_DIFF>>>`,
        diffBody,
        `<<<END_UNTRUSTED_DATA_${nonce}:CODE_DIFF>>>`,
      ].join("\n"),
    };
  }

  const contextBody = input.contextRes.contextText || "(None)";
  const nonce = mintFenceNonce([input.questionText, contextBody, input.cmdContext]);
  const sections = [
    "Answer the user question below using the fenced untrusted context.",
    "",
    "=== Question ===",
    input.questionText,
    "",
    `<<<UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
    contextBody,
    `<<<END_UNTRUSTED_DATA_${nonce}:CONTEXT_FILES>>>`,
  ];
  if (input.cmdContext) {
    sections.push(
      "",
      `<<<UNTRUSTED_DATA_${nonce}:COMMAND_OUTPUT>>>`,
      input.cmdContext.trim(),
      `<<<END_UNTRUSTED_DATA_${nonce}:COMMAND_OUTPUT>>>`,
    );
  }
  return {
    instructions: resolvedPreset.instructions,
    prompt: sections.join("\n"),
  };
}

function writeAtomicJson(targetPath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore
    }
    throw err;
  }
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

function handleInterruptedDispatch(
  signal: AbortSignal,
  settledWitnesses: Map<string, any>,
  input: ResolvedInputState,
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
    ...(input.kind === "review"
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
      : input.kind === "ask"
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

    if (adj.check) {
      let checkCwd: string;
      let extraEnv: Record<string, string> | undefined;
      try {
        const gitRoot = resolveGitRoot(runtime.cwd);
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

      if (!policy.quiet) {
        runtime.writeErr(`[check] Running command: ${adj.check}\n`);
      }
      const checkResult = await runCheckCommand(adj.check, {
        cwd: checkCwd,
        timeoutMs: adj.checkTimeout ?? 60_000,
        signal: adj.signal,
        inheritEnv: adj.checkEnvInherit,
        baseEnv: buildCheckBaseEnv(runtime.deps.env),
        extraEnv,
      });
      if (!policy.quiet) {
        runtime.writeErr(
          `[check] Outcome: ${checkResult.outcome} (exit ${checkResult.exitCode}, ${checkResult.durationMs}ms)\n`,
        );
      }
      if (adj.showCheckOutput) {
        if (checkResult.stdout) runtime.writeErr(`[check stdout]\n${checkResult.stdout}\n`);
        if (checkResult.stderr) runtime.writeErr(`[check stderr]\n${checkResult.stderr}\n`);
      }
      const diffSha = ((input.ledger as any).diff?.sha256 ?? input.envelopeDiffSha ?? "") as string;
      evidenceList.push(createCheckEvidence(checkResult, diffSha));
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
        checkResult: undefined,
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

  let checkResult: CheckRunResult | undefined;
  if (input.kind === "review" && input.reviewOpts.check) {
    const rev = input.reviewOpts;
    if (!policy.quiet) {
      runtime.writeErr(`[check] Running command: ${rev.check}\n`);
    }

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

      const extraEnv = rev.checkEnv ? parseCheckEnvEntries(rev.checkEnv) : undefined;
      checkResult = await runCheckCommand(rev.check!, {
        cwd: checkCwd,
        timeoutMs: rev.checkTimeout ?? 60_000,
        signal: rev.signal,
        inheritEnv: rev.checkEnvInherit,
        baseEnv: buildCheckBaseEnv(runtime.deps.env),
        extraEnv,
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

    if (!policy.quiet) {
      runtime.writeErr(
        `[check] Outcome: ${checkResult.outcome} (exit ${checkResult.exitCode}, ${checkResult.durationMs}ms)\n`,
      );
    }
    if (rev.showCheckOutput) {
      if (checkResult.stdout) runtime.writeErr(`[check stdout]\n${checkResult.stdout}\n`);
      if (checkResult.stderr) runtime.writeErr(`[check stderr]\n${checkResult.stderr}\n`);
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
    return fail(
      runtime,
      `Corroborate execution failed: ${err instanceof Error ? err.message : String(err)}\n`,
      "Corroborate failed",
      exitCode,
      DissentArgumentError.isInstance(err) ? "invalid-argument" : "corroborate-failed",
    );
  }

  const evidenceList: Evidence[] = [];
  if (input.kind === "review") {
    if (checkResult) {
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
      checkResult,
      evidenceList,
    },
  };
}

export function analyze(
  mode: PipelineMode,
  ledger: Ledger<unknown, string>,
  schemaState: SchemaPresetState,
  routesState: RoutesState,
  strictAuthorMatch: boolean | undefined,
  runtime: PipelineRuntime,
): StageResult<AnalyzeState> {
  let authorExclusionMatched = routesState.authorExclusionMatched;
  if (
    mode === "review" &&
    routesState.excludeAuthor &&
    routesState.matchedAuthorRoutes.length > 0
  ) {
    if (ledger.independence.excludedWitnesses.length === 0) {
      authorExclusionMatched = false;
      const warnMsg = `Warning: Author model '${routesState.matchedAuthorRoutes.join(", ")}' did not match any requested witness identifiers.\n`;
      if (strictAuthorMatch) {
        return fail(
          runtime,
          warnMsg,
          "Strict author match failed",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "author-match",
        );
      }
      runtime.writeErr(warnMsg);
    }
  }

  const answeredWitnessOutputs: Array<{ label: string; output: Record<string, unknown> }> = [];
  const consistencyWarnings: ConsistencyWarning[] = [];
  const promptInjectionSuspected: string[] = [];
  let contextInsufficientCount = 0;

  for (const [label, wRecord] of Object.entries(ledger.witnesses)) {
    if (wRecord.status === "answered" && wRecord.output) {
      const wOutput = wRecord.output as Record<string, unknown>;
      answeredWitnessOutputs.push({ label, output: wOutput });
      if (mode === "review") {
        if (wOutput["contextSufficient"] === false) {
          contextInsufficientCount++;
        }
        if (wOutput["promptInjectionSuspected"] === true) {
          promptInjectionSuspected.push(label);
        }
        const presetId = schemaState.resolvedPreset?.id;
        if (presetId) {
          consistencyWarnings.push(...checkWitnessConsistency(presetId, label, wOutput));
        }
      }
    }
  }

  const unanimousContextInsufficient =
    mode === "review" &&
    ledger.quorum.answered > 0 &&
    contextInsufficientCount === ledger.quorum.answered;

  let gateEnvelope: GateEnvelopeResult | null = null;
  if (mode === "review" || mode === "adjudicate") {
    if (schemaState.gateRule) {
      gateEnvelope = {
        rule: schemaState.gateRule,
        ...evaluateVerdictGate(schemaState.gateRule, answeredWitnessOutputs),
      };
    }
  }

  return {
    ok: true,
    value: {
      answeredWitnessOutputs,
      consistencyWarnings,
      promptInjectionSuspected,
      unanimousContextInsufficient,
      authorExclusionMatched,
      gateEnvelope,
    },
  };
}

export async function runAdjudicationStage(
  ledger: Ledger<unknown, string>,
  evidenceList: Evidence[],
  escalateOnReview: boolean,
  runtime: PipelineRuntime,
): Promise<StageResult<AdjudicateStageState>> {
  if (evidenceList.length === 0) {
    return {
      ok: true,
      value: { adjudicationResult: undefined, evidenceList },
    };
  }

  const validation = validateEvidenceAgainstPlan(
    evidenceList,
    ledger.plan.fields as Record<string, unknown>,
  );
  if (validation.unbound.length > 0) {
    const reasons = validation.unbound.map((u) => u.reason).join("; ");
    const msg = runtime.deps.stderr
      ? `Error: Unbound evidence pointer(s): ${reasons}\n`
      : validation.unbound.map((u) => `Error in evidence pointer: ${u.reason}\n`).join("");
    return fail(
      runtime,
      msg,
      `Unbound evidence pointers: ${reasons}`,
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "evidence-invalid",
    );
  }

  let adjudicationResult: Adjudication;
  try {
    adjudicationResult = await adjudicate(ledger, validation.valid, {
      escalateOnReview,
    });
  } catch (err) {
    return fail(
      runtime,
      `Adjudication failed: ${err instanceof Error ? err.message : String(err)}\n`,
      "Adjudication failed",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "adjudicate-failed",
    );
  }

  return {
    ok: true,
    value: {
      adjudicationResult,
      evidenceList,
    },
  };
}

export function serialize(
  input: ResolvedInputState,
  schemaState: SchemaPresetState,
  analyzeState: AnalyzeState,
  dispatchState: DispatchState,
  adjudicateState: AdjudicateStageState,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
  budgetState: BudgetState = {},
  routesState?: RoutesState,
): HandlerResult {
  const { ledger } = dispatchState;
  const { adjudicationResult, evidenceList } = adjudicateState;
  const { gateEnvelope } = analyzeState;
  const labelToRoute: Record<string, string> = {};
  if (routesState) {
    for (const r of routesState.parsedRoutes) {
      labelToRoute[r.label] = `${r.scheme}:${r.route}`;
    }
  }
  const actualCostUsd = computeActualCost(
    ledger.usage.perWitness,
    labelToRoute,
    budgetState.livePricing,
  );

  if (input.kind === "review") {
    const { status, exitCode } = computeStatusAndExitCode({
      gating: true,
      answeredCount: ledger.quorum.answered,
      totalWitnesses: ledger.quorum.listed,
      advisory: ledger.advisory,
      adjudicationVerdict: adjudicationResult?.verdict,
      failOn: policy.failOn,
      noEpistemicExit: policy.noEpistemicExit,
      unanimousContextInsufficient: analyzeState.unanimousContextInsufficient,
      truncatedDiff: input.diffRes.meta.truncated && !policy.allowTruncate,
      verdictGateBlocked: gateEnvelope?.blocked ?? false,
    });

    const mergedOmitted = Array.from(
      new Set([...input.diffRes.meta.omittedFiles, ...input.contextRes.omittedFiles]),
    );
    const envelope: CliEnvelope = {
      protocol: "dissent-cli/1",
      exitCode,
      status,
      gating: true,
      blind: true,
      preset: schemaState.presetMeta,
      gate: gateEnvelope,
      coverage: budgetState.coverage,
      estimate: budgetState.estimate,
      actualCostUsd,
      diff: { ...input.diffRes.meta, omittedFiles: mergedOmitted },
      contextFiles: input.contextRes.contextFiles,
      contextBytes: input.contextRes.contextBytes,
      blockedFiles: input.allBlocked,
      omittedFiles: mergedOmitted,
      unavailableContextFiles: input.contextRes.unavailableContextFiles,
      authorExclusionMatched: analyzeState.authorExclusionMatched,
      consistencyWarnings: analyzeState.consistencyWarnings,
      promptInjectionSuspected: analyzeState.promptInjectionSuspected,
      configOverrides: policy.configOverrides,
      usage: ledger.usage as Record<string, unknown>,
      ledger,
      adjudication: adjudicationResult,
    };

    let rendered = "";
    if (policy.format === "json") {
      envelope.rendered = formatLedger(
        ledger,
        adjudicationResult ? { adjudication: adjudicationResult } : undefined,
      );
      rendered = emitJsonEnvelope(runtime, envelope);
    } else {
      rendered = formatLedger(
        ledger,
        adjudicationResult ? { adjudication: adjudicationResult } : undefined,
      );
      if (gateEnvelope?.blocked) {
        rendered += `\n\n## Verdict gate: BLOCKED (${gateEnvelope.triggeredBy.join(", ")})\n`;
      }
      if (analyzeState.promptInjectionSuspected.length > 0) {
        rendered += `\n\n## Warning: Prompt injection suspected by witness(es): ${analyzeState.promptInjectionSuspected.join(", ")}\n`;
      }
      if (adjudicationResult) {
        rendered += `\n\n## Adjudication: ${adjudicationResult.verdict.toUpperCase()}\n`;
        rendered += `Verdict Reason: ${adjudicationResult.verdictReason}\n`;
      }
      if (analyzeState.consistencyWarnings.length > 0) {
        rendered += "\n\n## Consistency Warnings\n";
        for (const cw of analyzeState.consistencyWarnings) {
          rendered += `- [${cw.witnessLabel}] ${cw.message}\n`;
        }
      }
      runtime.writeOut(rendered + "\n");
    }

    if (policy.saveLedger) {
      writeAtomicJson(path.resolve(runtime.cwd, policy.saveLedger), envelope);
    }

    return { exitCode, envelope, output: rendered };
  }

  if (input.kind === "ask") {
    const { status, exitCode } = computeStatusAndExitCode({
      gating: false,
      answeredCount: ledger.quorum.answered,
      totalWitnesses: ledger.quorum.listed,
    });

    const resolvedPreset = schemaState.resolvedPreset!;
    const envelope: CliEnvelope = {
      protocol: "dissent-cli/1",
      exitCode,
      status,
      gating: false,
      blind: false,
      preset: schemaState.presetMeta ?? {
        id: resolvedPreset.id,
        version: resolvedPreset.version,
        templateHash: resolvedPreset.templateHash,
        schemaHash: resolvedPreset.schemaHash,
        instructionsHash: resolvedPreset.instructionsHash,
        ...(resolvedPreset.options ? { options: resolvedPreset.options } : {}),
      },
      coverage: budgetState.coverage,
      estimate: budgetState.estimate,
      actualCostUsd,
      contextFiles: input.contextRes.contextFiles,
      contextBytes: input.contextRes.contextBytes,
      blockedFiles: input.contextRes.blockedFiles,
      omittedFiles: input.contextRes.omittedFiles,
      usage: ledger.usage as Record<string, unknown>,
      ledger,
    };

    let rendered = "";
    if (policy.format === "json") {
      envelope.rendered = formatLedger(ledger);
      rendered = emitJsonEnvelope(runtime, envelope);
    } else {
      rendered = formatLedger(ledger);
      runtime.writeOut(rendered + "\n");
    }

    return { exitCode, envelope, output: rendered };
  }

  // mode === "adjudicate"
  const adjRes = adjudicationResult!;
  const { status, exitCode } = computeStatusAndExitCode({
    gating: true,
    answeredCount: ledger.quorum.answered,
    totalWitnesses: ledger.quorum.listed,
    adjudicationVerdict: adjRes.verdict,
    noEpistemicExit: policy.noEpistemicExit,
    verdictGateBlocked: gateEnvelope?.blocked ?? false,
  });

  const envelope: CliEnvelope = {
    protocol: "dissent-cli/1",
    exitCode,
    status,
    gating: true,
    blind: true,
    preset: schemaState.presetMeta,
    gate: gateEnvelope,
    ledger,
    adjudication: adjRes,
  };

  let rendered = "";
  if (policy.format === "json") {
    rendered = emitJsonEnvelope(runtime, envelope);
  } else {
    const gateHeader = gateEnvelope?.blocked
      ? `## Verdict gate: BLOCKED (${gateEnvelope.triggeredBy.join(", ")})\n\n`
      : "";
    rendered =
      gateHeader +
      `## Dissent Adjudication Report\n\n` +
      `- **Verdict:** ${adjRes.verdict.toUpperCase()}\n` +
      `- **Status:** ${status}\n` +
      `- **Exit code:** ${exitCode}\n` +
      `- **Evidence items evaluated:** ${evidenceList.length}\n` +
      `- **Settlements (${adjRes.settlements.length}):** ${adjRes.settlements.map((s) => s.path).join(", ") || "none"}\n` +
      `- **Conflicts (${adjRes.conflicts.length}):** ${adjRes.conflicts.map((c) => c.path).join(", ") || "none"}\n\n` +
      formatLedger(ledger, { adjudication: adjRes });
    runtime.writeOut(rendered + "\n");
  }

  return { exitCode, envelope, output: rendered, adjudication: adjRes };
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

  const inputRes = await resolveInput(mode, options, policy, runtime);
  if (!inputRes.ok) return inputRes.failure;

  const schemaRes = resolveSchemaPreset(inputRes.value, policy, runtime);
  if (!schemaRes.ok) return schemaRes.failure;

  const routesRes = resolveRoutes(inputRes.value, runtime);
  if (!routesRes.ok) return routesRes.failure;

  const promptState = buildPrompt(inputRes.value, schemaRes.value);

  const budgetRes = await preflightBudget(
    inputRes.value,
    schemaRes.value,
    routesRes.value,
    promptState,
    policy,
    runtime,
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
    strictAuthorMatch,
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

export interface StoredRunAdjudicationInput {
  ledger: Ledger<unknown, string>;
  gating?: boolean | undefined;
  target?: "working-tree" | "staged" | "base" | "pr" | "patch" | undefined;
  base?: string | undefined;
  head?: string | undefined;
  prNumber?: string | undefined;
  rawPatchText?: string | undefined;
  diffSha?: string | undefined;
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
  check?: string | undefined;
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
  if (input.target && input.target !== "pr" && input.target !== "patch") {
    try {
      const currentDiff = loadDiff({
        cwd: input.repoPath,
        staged: input.target === "staged",
        base: input.target === "base" ? input.base : undefined,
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
  if (input.check) {
    let wt: WorktreeSession | undefined;
    try {
      let effectiveCwd = input.repoPath;
      if (input.target === "base" || input.target === "pr" || input.target === "patch") {
        const gitRoot = resolveGitRoot(input.repoPath);
        wt = await createIsolatedWorktree({
          cwd: gitRoot,
          baseRef: input.base,
          pr: input.prNumber,
          patchText: input.rawPatchText,
        });
        effectiveCwd = wt.worktreePath;
        if (input.target === "pr") {
          const prDiff = loadDiff({ cwd: effectiveCwd, pr: input.prNumber });
          if (prDiff.meta.sha256 !== input.diffSha) {
            return {
              ok: false,
              message: `PR diff SHA changed since review (expected ${input.diffSha}, got ${prDiff.meta.sha256}). Re-run dissent_review before adjudicating.`,
            };
          }
        }
      }

      if (input.checkCwd) {
        const boundaryRoot = wt ? effectiveCwd : resolveGitRoot(input.repoPath);
        effectiveCwd = resolveContainedCheckCwd(boundaryRoot, effectiveCwd, input.checkCwd);
      }

      const extraEnv = parseCheckEnvEntries(input.checkEnv);
      const checkRes = await runCheckCommand(input.check, {
        cwd: effectiveCwd,
        timeoutMs: input.checkTimeout ?? input.timeoutMs ?? 120_000,
        signal: input.signal,
        extraEnv,
        inheritEnv: input.checkEnvInherit,
      });
      evidenceList.push(createCheckEvidence(checkRes, input.diffSha));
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
  let { status, exitCode } = computeStatusAndExitCode({
    gating: true,
    answeredCount: input.ledger.quorum.answered,
    totalWitnesses: input.ledger.quorum.listed,
    adjudicationVerdict: adj.verdict,
    verdictGateBlocked: analyzeRes.value.gateEnvelope?.blocked ?? false,
  });

  // Blocking Amendment 1: client-supplied evidence / structural receipts are non-gating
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

  const reply =
    `### Dissent Adjudication Report\n\n` +
    `- **Verdict:** ${effectiveVerdict.toUpperCase()}\n` +
    `- **Status:** ${status}\n` +
    `- **Exit Code:** ${exitCode}\n` +
    `- **Settlements (${adj.settlements.length}):** ${adj.settlements.map((s) => s.path).join(", ") || "none"}\n` +
    `- **Conflicts (${adj.conflicts.length}):** ${adj.conflicts.map((c) => c.path).join(", ") || "none"}\n\n` +
    formatLedger(input.ledger, { adjudication: adj }) +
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
