export const EXIT_CODES = {
  CLEAN: 0,
  CONFIG_OR_ARGUMENT_ERROR: 1,
  EPISTEMIC_ATTENTION_REQUIRED: 2,
  ALL_PROVIDERS_FAILED: 3,
  DETERMINISTIC_REJECTION: 4,
  SIGINT: 130,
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
  | "insufficient-quorum";

export interface ComputeExitCodeOptions {
  gating: boolean;
  answeredCount: number;
  totalWitnesses: number;
  advisory?: "clear" | "warnings" | "review-required" | undefined;
  adjudicationVerdict?: "confirmed" | "rejected" | "uncertain" | undefined;
  failOn?: "clear" | "warnings" | "review-required" | undefined;
  noEpistemicExit?: boolean | undefined;
  unanimousContextInsufficient?: boolean | undefined;
  truncatedDiff?: boolean | undefined;
  verdictGateBlocked?: boolean | undefined;
}

export function computeStatusAndExitCode(opts: ComputeExitCodeOptions): {
  status: CliStatus;
  exitCode: ExitCode;
} {
  // Precedence:
  // 1. All-failed (quorum answered == 0) -> 3
  if (opts.answeredCount === 0) {
    return { status: "all-failed", exitCode: EXIT_CODES.ALL_PROVIDERS_FAILED };
  }

  // 2. Non-gating commands (ask) -> exit 0 as long as answered >= 1
  if (!opts.gating) {
    return { status: "non-gating", exitCode: EXIT_CODES.CLEAN };
  }

  // 3. Deterministic rejection (NEVER suppressed by --no-epistemic-exit or answered=1)
  if (opts.adjudicationVerdict === "rejected") {
    return { status: "rejected", exitCode: EXIT_CODES.DETERMINISTIC_REJECTION };
  }

  // 4. Quorum collapsed to 1 answered -> exit 2 (epistemic attention required)
  if (opts.answeredCount === 1) {
    const code = opts.noEpistemicExit ? EXIT_CODES.CLEAN : EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;
    return { status: "insufficient-quorum", exitCode: code };
  }

  // 5. Remaining adjudication verdicts
  if (opts.adjudicationVerdict) {
    if (opts.adjudicationVerdict === "uncertain") {
      const code = opts.noEpistemicExit
        ? EXIT_CODES.CLEAN
        : EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;
      return { status: "uncertain", exitCode: code };
    }
    if (opts.verdictGateBlocked) {
      const code = opts.noEpistemicExit
        ? EXIT_CODES.CLEAN
        : EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;
      return { status: "blocked", exitCode: code };
    }
    if (opts.adjudicationVerdict === "confirmed") {
      // Check if truncated diff or unanimous context insufficient
      if (opts.truncatedDiff || opts.unanimousContextInsufficient) {
        const code = opts.noEpistemicExit
          ? EXIT_CODES.CLEAN
          : EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;
        return { status: "review-required", exitCode: code };
      }
      return { status: "confirmed", exitCode: EXIT_CODES.CLEAN };
    }
  }

  // 6. Preset verdict gate (any-quorum blocking fields)
  if (opts.verdictGateBlocked) {
    const code = opts.noEpistemicExit ? EXIT_CODES.CLEAN : EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;
    return { status: "blocked", exitCode: code };
  }

  // 5. Epistemic review advisory
  const advisory = opts.advisory ?? "clear";
  let status: CliStatus = advisory;

  if (opts.truncatedDiff || opts.unanimousContextInsufficient) {
    status = "review-required";
  }

  const failOn = opts.failOn ?? "review-required";
  const shouldFail =
    (failOn === "review-required" && status === "review-required") ||
    (failOn === "warnings" && (status === "warnings" || status === "review-required")) ||
    (failOn === "clear" && status !== "clear");

  let exitCode: ExitCode = EXIT_CODES.CLEAN;
  if (shouldFail) {
    exitCode = opts.noEpistemicExit ? EXIT_CODES.CLEAN : EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED;
  }

  return { status, exitCode };
}
