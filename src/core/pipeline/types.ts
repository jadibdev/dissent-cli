import fs from "node:fs";
import path from "node:path";
import type { corroborate, Evidence, Ledger, Adjudication } from "dissent";
import type { LoadedDiffResult, LoadedContextResult, OmittedFileEntry } from "../context-loader.js";
import type { ResolvedPreset, PresetGateRule } from "../presets.js";
import type { LoadedSchemaResult, SchemaPreflightResult } from "../schema-loader.js";
import type { ModelResolverDeps, ParsedWitnessRoute } from "../models.js";
import type {
  CostEstimate,
  GatewayCatalogEntry,
  ModelPricingEntry,
  PoolBudgets,
  RawGatewayMetadataResponse,
} from "../pricing.js";
import type { CheckRunResult } from "../check-runner.js";
import type { NamedCheckSpec } from "../auto-check.js";
import type { ConsistencyWarning } from "../consistency.js";
import { EXIT_CODES, type CliStatus, type ExitCode } from "../exit-codes.js";
import { buildErrorEnvelope, type CliErrorCode } from "../errors.js";
import type { ByteLimitCapKey, RepoConfig } from "../config.js";

export interface CommonHandlerDeps {
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  stdout?: ((msg: string) => void) | undefined;
  stderr?: ((msg: string) => void) | undefined;
  modelResolverDeps?: ModelResolverDeps | undefined;
  customCorroborate?: typeof corroborate | undefined;
  fetchGatewayMetadata?: (() => Promise<RawGatewayMetadataResponse>) | undefined;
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
  gateQuorum?: "any" | "majority" | "all" | undefined;
  schema?: string | undefined;
  option?: string[] | undefined;
  strictFillRequired?: boolean | undefined;
  strictCoverage?: boolean | undefined;
  files?: string[] | undefined;
  contextMode?: "changed-files" | "diff-only" | undefined;
  check?: string | string[] | undefined;
  autoCheck?: boolean | undefined;
  allowConfigChecks?: boolean | undefined;
  repoConfig?: RepoConfig | undefined;
  repoConfigTrusted?: boolean | undefined;
  repoConfigChecksFromRepo?: boolean | undefined;
  configOverrides?: string[] | undefined;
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
  noNoiseReduction?: boolean | undefined;
  saveLedger?: string | undefined;
  allowSecretFiles?: string[] | undefined;
  allowSecretContent?: boolean | undefined;
  timeout?: number | undefined;
  maxRetries?: number | undefined;
  maxConcurrency?: number | undefined;
  maxOutputTokens?: number | undefined;
  maxInputTokens?: number | undefined;
  maxCost?: number | undefined;
  fetchPricing?: boolean | undefined;
  output?: string | undefined;
  dryRun?: boolean | undefined;
  quiet?: boolean | undefined;
  signal?: AbortSignal | undefined;
  untrustedCapKeys?: ByteLimitCapKey[] | undefined;
}

export interface AskOptions {
  question?: string | undefined;
  promptFile?: string | undefined;
  stdin?: boolean | undefined;
  cmd?: string | undefined;
  cmdTimeout?: number | undefined;
  models?: string[] | undefined;
  preset?: string | undefined;
  gateQuorum?: "any" | "majority" | "all" | undefined;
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
  fetchPricing?: boolean | undefined;
  output?: string | undefined;
  dryRun?: boolean | undefined;
  quiet?: boolean | undefined;
  signal?: AbortSignal | undefined;
  repoConfig?: RepoConfig | undefined;
  repoConfigTrusted?: boolean | undefined;
  untrustedCapKeys?: ByteLimitCapKey[] | undefined;
  configOverrides?: string[] | undefined;
}

export interface AdjudicateOptions {
  ledgerPath: string;
  preset?: string | undefined;
  gateQuorum?: "any" | "majority" | "all" | undefined;
  evidence?: string[] | undefined;
  check?: string | string[] | undefined;
  autoCheck?: boolean | undefined;
  allowConfigChecks?: boolean | undefined;
  repoConfig?: RepoConfig | undefined;
  repoConfigTrusted?: boolean | undefined;
  repoConfigChecksFromRepo?: boolean | undefined;
  configOverrides?: string[] | undefined;
  checkCwd?: string | undefined;
  checkTimeout?: number | undefined;
  checkEnv?: string[] | undefined;
  checkEnvInherit?: boolean | undefined;
  showCheckOutput?: boolean | undefined;
  requireOfflineReceipt?: boolean | undefined;
  escalateOnReview?: boolean | undefined;
  format?: "text" | "json" | undefined;
  output?: string | undefined;
  noEpistemicExit?: boolean | undefined;
  quiet?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface GateEnvelopeResult {
  rule: PresetGateRule | null;
  blocked: boolean;
  triggeredBy: string[];
  disqualifiedWitnesses?: string[] | undefined;
}

export interface TruncatedWitnessInfo {
  label: string;
  reasoningTokens?: number | undefined;
  outputTokens?: number | undefined;
  maxOutputTokens: number;
  message?: string | undefined;
}

export interface CheckSummaryEntry {
  name: string;
  command: string;
  source?: "cli" | "config" | "auto-check" | undefined;
  scriptBody?: string | undefined;
  outcome: "pass" | "fail" | "unknown";
  envMissing?: boolean | undefined;
  exitCode: number | null;
  durationMs: number;
  truncated: boolean;
  error?: string | undefined;
}

export function toCheckSummaryEntries(results: CheckRunResult[]): CheckSummaryEntry[] {
  return results.map((r, i) => ({
    name: r.name ?? `check-${i + 1}`,
    command: r.command,
    ...(r.source !== undefined ? { source: r.source } : {}),
    ...(r.scriptBody !== undefined ? { scriptBody: r.scriptBody } : {}),
    outcome: r.outcome,
    ...(r.envMissing ? { envMissing: true } : {}),
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    truncated: r.truncated,
    ...(r.error !== undefined ? { error: r.error } : {}),
  }));
}

export interface ReviewCoverage {
  partial: boolean;
  totalBytes: number;
  reviewedBytes: number;
  limitBytes: number;
  limitingModel?: string | undefined;
  limitingContextWindow?: number | undefined;
  context: {
    attachedBytes: number;
    truncated: boolean;
    unavailableFiles: string[];
  };
  omitted: OmittedFileEntry[];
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
  reviewCoverage?: ReviewCoverage | undefined;
  contextFiles?: string[] | undefined;
  contextBytes?: number | undefined;
  blockedFiles?: string[] | undefined;
  omittedFiles?: string[] | undefined;
  unavailableContextFiles?: string[] | undefined;
  authorExclusionMatched?: boolean | undefined;
  consistencyWarnings?: ConsistencyWarning[] | undefined;
  truncatedWitnesses?: TruncatedWitnessInfo[] | undefined;
  capabilityWarnings?: string[] | undefined;
  hints?: string[] | undefined;
  promptInjectionSuspected?: string[] | undefined;
  checks?: CheckSummaryEntry[] | undefined;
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
  gateQuorum: "any" | "majority" | "all" | undefined;
  noEpistemicExit: boolean;
  strictFillRequired: boolean | undefined;
  strictCoverage: boolean | undefined;
  timeoutMs: number;
  maxRetries: number;
  maxConcurrency: number;
  maxOutputTokens: number;
  maxOutputTokensExplicit?: boolean | undefined;
  maxInputTokens: number | undefined;
  maxCost: number | undefined;
  escalateOnReview: boolean;
  quiet: boolean;
  allowTruncate: boolean;
  dryRun: boolean;
  fetchPricing?: boolean | undefined;
  output?: string | undefined;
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
      resolvedChecks: NamedCheckSpec[];
      poolBudgets?: PoolBudgets | undefined;
      effectiveDiffLimitBytes: number;
      effectiveContextLimitBytes: number;
    }
  | {
      kind: "ask";
      questionText: string;
      cmdContext: string;
      contextRes: LoadedContextResult;
      askOpts: AskOptions;
      poolBudgets?: PoolBudgets | undefined;
      effectiveContextLimitBytes: number;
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
      envelopeTruncatedDiff: boolean;
      adjudicateOpts: AdjudicateOptions;
      resolvedChecks: NamedCheckSpec[];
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
  normalizedSchema?: Record<string, unknown> | undefined;
  normalizedSchemaBytes: number;
  aiSchema: LoadedSchemaResult["aiSchema"] | undefined;
  compare: unknown;
  strictCoverage: boolean;
  customSchemaInput: unknown;
  gateRule: PresetGateRule | null;
}

export interface RoutesState {
  parsedRoutes: ParsedWitnessRoute[];
  effectiveRoutes: ParsedWitnessRoute[];
  matchedAuthorRoutes: string[];
  excludeAuthor: boolean;
  authorExclusionMatched: boolean;
}

export interface BudgetState {
  shortCircuit?: HandlerResult | undefined;
  coverage?: SchemaPreflightResult | undefined;
  estimate?: CostEstimate | undefined;
  livePricing?: Record<string, ModelPricingEntry> | undefined;
  liveCatalog?: Record<string, GatewayCatalogEntry> | undefined;
  capabilityWarnings?: string[] | undefined;
}

export interface PromptState {
  instructions: string;
  prompt: string;
}

export interface DispatchState {
  ledger: Ledger<unknown, string>;
  checkResults?: CheckRunResult[] | undefined;
  evidenceList: Evidence[];
}

export interface AnalyzeState {
  answeredWitnessOutputs: Array<{ label: string; output: Record<string, unknown> }>;
  consistentAnsweredCount: number;
  disqualifiedWitnesses: string[];
  consistencyWarnings: ConsistencyWarning[];
  truncatedWitnesses: TruncatedWitnessInfo[];
  providerHints?: string[] | undefined;
  promptInjectionSuspected: string[];
  contextInsufficientQuorum: boolean;
  unanimousContextInsufficient: boolean;
  authorExclusionMatched: boolean;
  gateEnvelope: GateEnvelopeResult | null;
}

export interface AdjudicateStageState {
  adjudicationResult: Adjudication | undefined;
  evidenceList: Evidence[];
}

export function emitJsonEnvelope(runtime: PipelineRuntime, envelope: CliEnvelope): string {
  const rendered = JSON.stringify(envelope, null, 2);
  runtime.writeOut(rendered + "\n");
  runtime.jsonEmitted = true;
  runtime.deps.onJsonEmitted?.();
  return rendered;
}

export function fail(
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

export function writeAtomicUtf8(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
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

export function writeAtomicJson(targetPath: string, payload: unknown): void {
  writeAtomicUtf8(targetPath, JSON.stringify(payload, null, 2));
}

export function buildCheckBaseEnv(depsEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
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
