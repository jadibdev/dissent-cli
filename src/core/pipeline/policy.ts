import { DEFAULT_MAX_OUTPUT_TOKENS } from "../pricing.js";
import { EXIT_CODES } from "../exit-codes.js";
import {
  fail,
  type AdjudicateOptions,
  type AskOptions,
  type PipelineMode,
  type PipelinePolicy,
  type PipelineRuntime,
  type ReviewOptions,
  type StageResult,
} from "./types.js";

const VALID_FORMATS = new Set(["text", "json"]);
const VALID_FAIL_ON = new Set(["clear", "warnings", "review-required"]);
const VALID_CONTEXT_MODES = new Set(["changed-files", "diff-only"]);
const VALID_GATE_QUORUMS = new Set(["any", "majority", "all"]);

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
    const configOverridesCopy = rev.configOverrides ? [...rev.configOverrides] : undefined;
    runtime.configOverrides = configOverridesCopy;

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

    const rawGateQuorum = rev.gateQuorum ?? rev.repoConfig?.gateQuorum;
    if (rawGateQuorum !== undefined && !VALID_GATE_QUORUMS.has(rawGateQuorum)) {
      return fail(
        runtime,
        `Error: Invalid --gate-quorum '${String(rawGateQuorum)}'. Expected 'any', 'majority', or 'all'.\n`,
        "Invalid gate quorum",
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
        gateQuorum: rawGateQuorum as "any" | "majority" | "all" | undefined,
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
        configOverrides: configOverridesCopy,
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
    const configOverridesCopy = ask.configOverrides ? [...ask.configOverrides] : undefined;
    runtime.configOverrides = configOverridesCopy;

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
        gateQuorum: undefined,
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
        configOverrides: configOverridesCopy,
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
  const rawGateQuorum = adj.gateQuorum;
  if (rawGateQuorum !== undefined && !VALID_GATE_QUORUMS.has(rawGateQuorum)) {
    return fail(
      runtime,
      `Error: Invalid --gate-quorum '${String(rawGateQuorum)}'. Expected 'any', 'majority', or 'all'.\n`,
      "Invalid gate quorum",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "invalid-argument",
    );
  }
  runtime.format = rawFormat as "text" | "json";
  runtime.gating = true;
  const adjConfigOverrides = adj.configOverrides ? [...adj.configOverrides] : undefined;
  runtime.configOverrides = adjConfigOverrides;

  return {
    ok: true,
    value: {
      mode,
      gating: true,
      blind: true,
      format: runtime.format,
      failOn: "review-required",
      gateQuorum: rawGateQuorum as "any" | "majority" | "all" | undefined,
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
      configOverrides: adjConfigOverrides,
    },
  };
}
