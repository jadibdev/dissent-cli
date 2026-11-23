export interface ConsistencyWarning {
  witnessLabel: string;
  presetId: string;
  field: string;
  code?: string | undefined;
  message: string;
}

function isEmptyOrNoneText(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const norm = value.trim().toLowerCase();
  return norm === "" || norm === "none" || norm === "n/a" || norm === "nil";
}

export function checkWitnessConsistency(
  presetId: string,
  witnessLabel: string,
  output: unknown,
): ConsistencyWarning[] {
  const warnings: ConsistencyWarning[] = [];
  if (!output || typeof output !== "object") return warnings;

  const rec = output as Record<string, unknown>;

  if (presetId === "code-review") {
    // weakensTests: true with hasBlockingIssue: false
    if (rec["weakensTests"] === true && rec["hasBlockingIssue"] === false) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "hasBlockingIssue",
        code: "weakens-tests-not-blocking",
        message: "Logical contradiction: 'weakensTests' is true but 'hasBlockingIssue' is false.",
      });
    }
    // securityConcern: true with hasBlockingIssue: false
    if (rec["securityConcern"] === true && rec["hasBlockingIssue"] === false) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "hasBlockingIssue",
        code: "security-concern-not-blocking",
        message:
          "Logical contradiction: 'securityConcern' is true but 'hasBlockingIssue' is false.",
      });
    }
    if (rec["contextSufficient"] === false && rec["hasBlockingIssue"] === false) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "contextSufficient",
        code: "insufficient-context-cleared",
        message:
          "Logical contradiction: 'contextSufficient' is false but 'hasBlockingIssue' is false.",
      });
    }
    if (
      rec["hasBlockingIssue"] === true &&
      typeof rec["blockingIssues"] === "string" &&
      isEmptyOrNoneText(rec["blockingIssues"])
    ) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "blockingIssues",
        code: "has-blocking-issue-empty",
        message:
          "Logical contradiction: 'hasBlockingIssue' is true but 'blockingIssues' describes no issues.",
      });
    }
    if (
      rec["hasBlockingIssue"] === false &&
      typeof rec["blockingIssues"] === "string" &&
      !isEmptyOrNoneText(rec["blockingIssues"])
    ) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "hasBlockingIssue",
        code: "blocking-issues-without-flag",
        message:
          "Logical contradiction: 'blockingIssues' is non-empty while 'hasBlockingIssue' is false.",
      });
    }
  }

  if (presetId === "security-audit") {
    // hasVulnerability: false with severity !== 'none'
    if (rec["hasVulnerability"] === false && rec["severity"] && rec["severity"] !== "none") {
      warnings.push({
        witnessLabel,
        presetId,
        field: "severity",
        message: `Logical contradiction: 'hasVulnerability' is false but 'severity' is '${rec["severity"]}'.`,
      });
    }
    // hasVulnerability: true with severity === 'none'
    if (rec["hasVulnerability"] === true && rec["severity"] === "none") {
      warnings.push({
        witnessLabel,
        presetId,
        field: "severity",
        message: "Logical contradiction: 'hasVulnerability' is true but 'severity' is 'none'.",
      });
    }
    // hasVulnerability: false with category !== 'none'
    if (rec["hasVulnerability"] === false && rec["category"] && rec["category"] !== "none") {
      warnings.push({
        witnessLabel,
        presetId,
        field: "category",
        message: `Logical contradiction: 'hasVulnerability' is false but 'category' is '${rec["category"]}'.`,
      });
    }
    if (rec["contextSufficient"] === false && rec["hasBlockingIssue"] === false) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "contextSufficient",
        code: "insufficient-context-cleared",
        message:
          "Logical contradiction: 'contextSufficient' is false but 'hasBlockingIssue' is false.",
      });
    }
    if (
      (rec["severity"] === "high" || rec["severity"] === "critical") &&
      rec["category"] === "none"
    ) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "category",
        code: "high-severity-none-category",
        message: `Logical contradiction: 'severity' is '${String(rec["severity"])}' while 'category' is 'none'.`,
      });
    }
    if (
      rec["hasBlockingIssue"] === true &&
      Array.isArray(rec["findings"]) &&
      rec["findings"].length === 0
    ) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "findings",
        code: "has-blocking-issue-empty",
        message: "Logical contradiction: 'hasBlockingIssue' is true but 'findings' is empty.",
      });
    }
    if (rec["severity"] === "none" && rec["hasBlockingIssue"] === true) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "severity",
        code: "severity-none-with-block",
        message: "Logical contradiction: 'severity' is 'none' while 'hasBlockingIssue' is true.",
      });
    }
  }

  if (presetId === "bug-diagnosis") {
    // contextSufficient: false with fixStrategy !== 'needs-investigation'
    if (
      rec["contextSufficient"] === false &&
      rec["fixStrategy"] &&
      rec["fixStrategy"] !== "needs-investigation"
    ) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "fixStrategy",
        message: `Logical contradiction: 'contextSufficient' is false but 'fixStrategy' is '${rec["fixStrategy"]}'.`,
      });
    }
    // isConfirmedBug: false with fixStrategy !== 'needs-investigation'
    if (
      rec["isConfirmedBug"] === false &&
      rec["fixStrategy"] &&
      rec["fixStrategy"] !== "needs-investigation"
    ) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "fixStrategy",
        message: `Logical contradiction: 'isConfirmedBug' is false but 'fixStrategy' is '${rec["fixStrategy"]}'.`,
      });
    }
    if (rec["isConfirmedBug"] === true && rec["contextSufficient"] === false) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "isConfirmedBug",
        code: "confirmed-bug-insufficient-context",
        message:
          "Logical contradiction: 'isConfirmedBug' is true while 'contextSufficient' is false.",
      });
    }
  }

  if (presetId === "architecture-decision") {
    if (rec["recommendedChoice"] === "needs-more-info" && rec["migrationRisk"] === "low") {
      warnings.push({
        witnessLabel,
        presetId,
        field: "migrationRisk",
        code: "needs-more-info-low-risk",
        message:
          "Logical contradiction: 'recommendedChoice' is 'needs-more-info' while 'migrationRisk' is 'low'.",
      });
    }
  }

  if (presetId === "ask-general") {
    if (rec["contextSufficient"] === false && rec["confidence"] === "high") {
      warnings.push({
        witnessLabel,
        presetId,
        field: "confidence",
        code: "high-confidence-insufficient-context",
        message:
          "Logical contradiction: 'contextSufficient' is false while 'confidence' is 'high'.",
      });
    }
  }

  return warnings;
}
