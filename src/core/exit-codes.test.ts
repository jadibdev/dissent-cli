import { describe, it, expect } from "vitest";
import { computeStatusAndExitCode, EXIT_CODES } from "./exit-codes.js";

describe("exit-codes.ts", () => {
  it("returns exit 3 (all-failed) when answeredCount is 0, beating epistemic code 2", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 0,
      totalWitnesses: 3,
      advisory: "review-required",
    });
    expect(res.status).toBe("all-failed");
    expect(res.exitCode).toBe(EXIT_CODES.ALL_PROVIDERS_FAILED);
  });

  it("returns exit 0 with non-gating status for ask when answeredCount >= 1", () => {
    const res = computeStatusAndExitCode({
      gating: false,
      answeredCount: 2,
      totalWitnesses: 3,
      advisory: "review-required", // Even if advisory is review-required, ask is non-gating!
    });
    expect(res.status).toBe("non-gating");
    expect(res.exitCode).toBe(EXIT_CODES.CLEAN);
  });

  it("returns exit 2 when answeredCount collapses to 1", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 1,
      totalWitnesses: 3,
    });
    expect(res.status).toBe("insufficient-quorum");
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

    // Suppressed to 0 when noEpistemicExit is set
    const suppressed = computeStatusAndExitCode({
      gating: true,
      answeredCount: 1,
      totalWitnesses: 3,
      noEpistemicExit: true,
    });
    expect(suppressed.exitCode).toBe(EXIT_CODES.CLEAN);
  });

  it("returns exit 4 on deterministic adjudication rejection, NEVER suppressed by noEpistemicExit", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      adjudicationVerdict: "rejected",
      noEpistemicExit: true, // MUST NOT suppress 4!
    });
    expect(res.status).toBe("rejected");
    expect(res.exitCode).toBe(EXIT_CODES.DETERMINISTIC_REJECTION);
  });

  it("returns exit 4 on rejected adjudication even when answeredCount is 1 and noEpistemicExit is true", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 1,
      totalWitnesses: 3,
      adjudicationVerdict: "rejected",
      noEpistemicExit: true,
    });
    expect(res.status).toBe("rejected");
    expect(res.exitCode).toBe(EXIT_CODES.DETERMINISTIC_REJECTION);
  });

  it("returns exit 2 on uncertain adjudication verdict, suppressed by noEpistemicExit", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      adjudicationVerdict: "uncertain",
    });
    expect(res.status).toBe("uncertain");
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

    const suppressed = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      adjudicationVerdict: "uncertain",
      noEpistemicExit: true,
    });
    expect(suppressed.exitCode).toBe(EXIT_CODES.CLEAN);
  });

  it("respects failOn threshold", () => {
    // warnings with default failOn review-required -> passes
    const passRes = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      advisory: "warnings",
      failOn: "review-required",
    });
    expect(passRes.exitCode).toBe(EXIT_CODES.CLEAN);

    // warnings with failOn warnings -> fails with exit 2
    const failRes = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      advisory: "warnings",
      failOn: "warnings",
    });
    expect(failRes.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
  });

  it("upgrades clean to review-required when diff was truncated", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      advisory: "clear",
      truncatedDiff: true,
    });
    expect(res.status).toBe("review-required");
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
  });

  it("upgrades clean to review-required when witnesses unanimously report contextSufficient: false", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      advisory: "clear",
      unanimousContextInsufficient: true,
    });
    expect(res.status).toBe("review-required");
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
  });

  it("blocks with exit 2 and status 'blocked' when verdictGateBlocked is true (never suppressed by --no-epistemic-exit)", () => {
    const res = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      advisory: "clear",
      verdictGateBlocked: true,
    });
    expect(res.status).toBe("blocked");
    expect(res.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

    // --no-epistemic-exit NEVER suppresses blocked
    const notSuppressed = computeStatusAndExitCode({
      gating: true,
      answeredCount: 3,
      totalWitnesses: 3,
      advisory: "clear",
      verdictGateBlocked: true,
      noEpistemicExit: true,
    });
    expect(notSuppressed.status).toBe("blocked");
    expect(notSuppressed.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

    // blocked beats answered=1 and uncertain even with noEpistemicExit
    const answeredOneBlocked = computeStatusAndExitCode({
      gating: true,
      answeredCount: 1,
      totalWitnesses: 3,
      verdictGateBlocked: true,
      noEpistemicExit: true,
    });
    expect(answeredOneBlocked.status).toBe("blocked");
    expect(answeredOneBlocked.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

    const uncertainBlocked = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      adjudicationVerdict: "uncertain",
      verdictGateBlocked: true,
      noEpistemicExit: true,
    });
    expect(uncertainBlocked.status).toBe("blocked");
    expect(uncertainBlocked.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);

    // blocked beats confirmed check
    const confirmedBlocked = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      adjudicationVerdict: "confirmed",
      verdictGateBlocked: true,
    });
    expect(confirmedBlocked.status).toBe("blocked");
    expect(confirmedBlocked.exitCode).toBe(EXIT_CODES.EPISTEMIC_ATTENTION_REQUIRED);
  });

  it("maps checkEnvMissing to unsuppressible exit 1 while preserving exit 4 when rejected beats it", () => {
    const envOnly = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      adjudicationVerdict: "uncertain",
      checkEnvMissing: true,
      noEpistemicExit: true,
    });
    expect(envOnly.status).toBe("error");
    expect(envOnly.exitCode).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);

    const mixedFailAndEnv = computeStatusAndExitCode({
      gating: true,
      answeredCount: 2,
      totalWitnesses: 2,
      adjudicationVerdict: "rejected",
      checkEnvMissing: true,
      noEpistemicExit: true,
    });
    expect(mixedFailAndEnv.status).toBe("rejected");
    expect(mixedFailAndEnv.exitCode).toBe(EXIT_CODES.DETERMINISTIC_REJECTION);
  });
});
