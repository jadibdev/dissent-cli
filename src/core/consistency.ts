export interface ConsistencyWarning {
  witnessLabel: string;
  presetId: string;
  field: string;
  message: string;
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
        message: "Logical contradiction: 'weakensTests' is true but 'hasBlockingIssue' is false.",
      });
    }
    // securityConcern: true with hasBlockingIssue: false
    if (rec["securityConcern"] === true && rec["hasBlockingIssue"] === false) {
      warnings.push({
        witnessLabel,
        presetId,
        field: "hasBlockingIssue",
        message:
          "Logical contradiction: 'securityConcern' is true but 'hasBlockingIssue' is false.",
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
  }

  return warnings;
}
