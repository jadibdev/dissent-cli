export const EXIT_CODES = {
  CLEAN: 0,
  CONFIG_OR_ARGUMENT_ERROR: 1,
  EPISTEMIC_ATTENTION_REQUIRED: 2,
  ALL_PROVIDERS_FAILED: 3,
  DETERMINISTIC_REJECTION: 4,
  SIGINT: 130,
  SIGTERM: 143,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export type CliStatus =
  | "clear"
  | "warnings"
  | "review-required"
  | "blocked"
  | "confirmed"
  | "rejected"
  | "uncertain"
  | "non-gating"
  | "all-failed"
  | "insufficient-quorum"
  | "error"
  | "interrupted";

export type FailOnThreshold = "clear" | "warnings" | "review-required";

export type RunOutcome =
  | { kind: "input-error" }
  | { kind: "interrupted"; signal?: "SIGINT" | "SIGTERM" | undefined }
  | { kind: "rejected" }
  | { kind: "blocked" }
  | { kind: "truncated" }
  | { kind: "all-failed" }
  | { kind: "insufficient-quorum" }
  | { kind: "uncertain" }
  | { kind: "review-required"; reason?: "context" | "advisory" | undefined }
  | { kind: "confirmed" }
  | { kind: "warnings" }
  | { kind: "clear" }
  | { kind: "non-gating" };

export interface ComputeExitCodeOptions {
  gating: boolean;
  answeredCount: number;
  consistentAnsweredCount?: number | undefined;
  totalWitnesses: number;
  advisory?: "clear" | "warnings" | "review-required" | undefined;
  adjudicationVerdict?: "confirmed" | "rejected" | "uncertain" | undefined;
  failOn?: FailOnThreshold | undefined;
  noEpistemicExit?: boolean | undefined;
  contextInsufficientQuorum?: boolean | undefined;
  unanimousContextInsufficient?: boolean | undefined;
  truncatedDiff?: boolean | undefined;
  verdictGateBlocked?: boolean | undefined;
  checkEnvMissing?: boolean | undefined;
}

export function resolveRunOutcome(
  outcome: RunOutcome,
  opts: { failOn?: FailOnThreshold | undefined; noEpistemicExit?: boolean | undefined } = {},
): { status: CliStatus; exitCode: ExitCode } {
  const noEpistemic = Boolean(opts.noEpistemicExit);
  const failOn: FailOnThreshold = opts.failOn ?? "review-required";
  const epistemicCode = noEpistemic ? EXIT_CODES.CLEAN : EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;

  switch (outcome.kind) {
    case "input-error":
      return { status: "error", exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR };
    case "interrupted":
      return {
        status: "interrupted",
        exitCode: outcome.signal === "SIGTERM" ? EXIT_CODES.SIGTERM : EXIT_CODES.SIGINT,
      };
    case "rejected":
      // NEVER suppressed by --no-epistemic-exit
      return { status: "rejected", exitCode: EXIT_CODES.DETERMINISTIC_REJECTION };
    case "blocked":
      // NEVER suppressed by --no-epistemic-exit
      return { status: "blocked", exitCode: EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED };
    case "truncated":
      return { status: "review-required", exitCode: epistemicCode };
    case "all-failed":
      return { status: "all-failed", exitCode: EXIT_CODES.ALL_PROVIDERS_FAILED };
    case "insufficient-quorum":
      return { status: "insufficient-quorum", exitCode: epistemicCode };
    case "uncertain":
      return { status: "uncertain", exitCode: epistemicCode };
    case "review-required":
      return { status: "review-required", exitCode: epistemicCode };
    case "confirmed":
      return { status: "confirmed", exitCode: EXIT_CODES.CLEAN };
    case "warnings": {
      const shouldFail = failOn === "warnings" || failOn === "clear";
      return {
        status: "warnings",
        exitCode: shouldFail ? epistemicCode : EXIT_CODES.CLEAN,
      };
    }
    case "clear":
      return { status: "clear", exitCode: EXIT_CODES.CLEAN };
    case "non-gating":
      return { status: "non-gating", exitCode: EXIT_CODES.CLEAN };
  }
}

export function computeStatusAndExitCode(opts: ComputeExitCodeOptions): {
  status: CliStatus;
  exitCode: ExitCode;
} {
  // Precedence:
  // 1. Pre-dispatch truncated diff (gating, evaluated before answeredCount === 0) -> 2 (review-required)
  if (opts.gating && opts.truncatedDiff && opts.answeredCount === 0) {
    return resolveRunOutcome({ kind: "truncated" }, opts);
  }

  // 2. All-failed (quorum answered == 0) -> 3
  if (opts.answeredCount === 0) {
    return resolveRunOutcome({ kind: "all-failed" }, opts);
  }

  // 3. Non-gating commands (ask) -> exit 0 as long as answered >= 1
  if (!opts.gating) {
    return resolveRunOutcome({ kind: "non-gating" }, opts);
  }

  // 4. Deterministic rejection (NEVER suppressed by --no-epistemic-exit or answered=1)
  if (opts.adjudicationVerdict === "rejected") {
    return resolveRunOutcome({ kind: "rejected" }, opts);
  }

  // 5. Preset verdict gate (NEVER suppressed by --no-epistemic-exit; beats answered=1, uncertain, and confirmed)
  if (opts.verdictGateBlocked) {
    return resolveRunOutcome({ kind: "blocked" }, opts);
  }

  // 5b. Missing check runtime dependencies (never exit 0 or false exit 4; unsuppressible exit 1)
  if (opts.checkEnvMissing) {
    return resolveRunOutcome({ kind: "input-error" }, opts);
  }

  // 6. Reliable quorum collapsed: all answering witnesses contradicted themselves -> review-required (2),
  //    or only 1 consistent witness remains -> insufficient-quorum (2)
  const effectiveAnswered = opts.consistentAnsweredCount ?? opts.answeredCount;
  if (effectiveAnswered === 0) {
    return resolveRunOutcome({ kind: "review-required", reason: "advisory" }, opts);
  }
  if (effectiveAnswered === 1) {
    return resolveRunOutcome({ kind: "insufficient-quorum" }, opts);
  }

  const contextInsufficient = Boolean(
    opts.contextInsufficientQuorum || opts.unanimousContextInsufficient,
  );

  // 7. Remaining adjudication verdicts
  if (opts.adjudicationVerdict === "uncertain") {
    return resolveRunOutcome({ kind: "uncertain" }, opts);
  }
  if (opts.adjudicationVerdict === "confirmed") {
    if (opts.truncatedDiff) {
      return resolveRunOutcome({ kind: "truncated" }, opts);
    }
    if (contextInsufficient) {
      return resolveRunOutcome({ kind: "review-required", reason: "context" }, opts);
    }
    return resolveRunOutcome({ kind: "confirmed" }, opts);
  }

  // 8. Epistemic review advisory / truncation / insufficient context
  if (opts.truncatedDiff) {
    return resolveRunOutcome({ kind: "truncated" }, opts);
  }
  if (contextInsufficient) {
    return resolveRunOutcome({ kind: "review-required", reason: "context" }, opts);
  }

  const advisory = opts.advisory ?? "clear";
  if (advisory === "review-required") {
    return resolveRunOutcome({ kind: "review-required", reason: "advisory" }, opts);
  }
  if (advisory === "warnings") {
    return resolveRunOutcome({ kind: "warnings" }, opts);
  }
  return resolveRunOutcome({ kind: "clear" }, opts);
}
