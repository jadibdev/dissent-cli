import path from "node:path";
import { formatLedger } from "dissent";
import { computeActualCost } from "../pricing.js";
import { computeStatusAndExitCode } from "../exit-codes.js";
import {
  emitJsonEnvelope,
  toCheckSummaryEntries,
  writeAtomicJson,
  type AdjudicateStageState,
  type AnalyzeState,
  type BudgetState,
  type CheckSummaryEntry,
  type CliEnvelope,
  type DispatchState,
  type HandlerResult,
  type PipelinePolicy,
  type PipelineRuntime,
  type ResolvedInputState,
  type ReviewCoverage,
  type RoutesState,
  type SchemaPresetState,
  type TruncatedWitnessInfo,
} from "./types.js";

export function formatTruncationWarningsSection(
  truncatedWitnesses: TruncatedWitnessInfo[],
): string {
  if (truncatedWitnesses.length === 0) return "";
  const lines = ["\n\n## Output Truncation Warnings (finishReason: length)"];
  for (const tw of truncatedWitnesses) {
    if (tw.message) {
      lines.push(`- [${tw.label}] ${tw.message}`);
    } else {
      const details: string[] = [];
      if (tw.outputTokens !== undefined) details.push(`outputTokens: ${tw.outputTokens}`);
      details.push(
        `reasoningTokens: ${tw.reasoningTokens !== undefined ? tw.reasoningTokens : "n/a"}`,
      );
      details.push(`maxOutputTokens: ${tw.maxOutputTokens}`);
      lines.push(
        `- [${tw.label}] Output token budget exhausted (${details.join(", ")}) before completing schema JSON; retry with a higher --max-output-tokens.`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

export function formatProviderHintsSection(providerHints: string[] | undefined): string {
  if (!providerHints || providerHints.length === 0) return "";
  return "\n\n## Provider Access Hints\n" + providerHints.map((h) => `- ${h}`).join("\n") + "\n";
}

export function formatChecksSection(checks: CheckSummaryEntry[] | undefined): string {
  if (!checks || checks.length === 0) return "";
  const lines = ["\n\n## Checks"];
  for (const c of checks) {
    const statusLabel = c.envMissing
      ? "ENV-MISSING (exit 1)"
      : `${c.outcome.toUpperCase()} (exit ${c.exitCode})`;
    const bodySuffix = c.scriptBody ? ` -> ${c.scriptBody}` : "";
    lines.push(
      `- **${c.name}** (\`${c.command}${bodySuffix}\`): ${statusLabel}, ${c.durationMs}ms`,
    );
  }
  return lines.join("\n");
}
import type { OmittedFileEntry } from "../context-loader.js";

function mergeOmittedEntries(
  diffEntries: OmittedFileEntry[] = [],
  contextEntries: OmittedFileEntry[] = [],
): OmittedFileEntry[] {
  const seen = new Set<string>();
  const merged: OmittedFileEntry[] = [];
  for (const entry of [...diffEntries, ...contextEntries]) {
    const key = `${entry.path}\0${entry.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(entry);
    }
  }
  return merged;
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
  const checksSummary =
    dispatchState.checkResults && dispatchState.checkResults.length > 0
      ? toCheckSummaryEntries(dispatchState.checkResults)
      : undefined;
  const checkEnvMissing = Boolean(dispatchState.checkResults?.some((r) => r.envMissing));

  if (input.kind === "review") {
    const { status, exitCode } = computeStatusAndExitCode({
      gating: true,
      answeredCount: ledger.quorum.answered,
      consistentAnsweredCount: analyzeState.consistentAnsweredCount,
      totalWitnesses: ledger.quorum.listed,
      advisory: ledger.advisory,
      adjudicationVerdict: adjudicationResult?.verdict,
      failOn: policy.failOn,
      noEpistemicExit: policy.noEpistemicExit,
      contextInsufficientQuorum: analyzeState.contextInsufficientQuorum,
      unanimousContextInsufficient: analyzeState.unanimousContextInsufficient,
      truncatedDiff: input.diffRes.meta.truncated,
      verdictGateBlocked: gateEnvelope?.blocked ?? false,
      checkEnvMissing,
    });

    const mergedOmitted = Array.from(
      new Set([...input.diffRes.meta.omittedFiles, ...input.contextRes.omittedFiles]),
    );
    const mergedOmittedEntries = mergeOmittedEntries(
      input.diffRes.meta.omittedEntries,
      input.contextRes.omittedEntries,
    );
    const reviewCoverage: ReviewCoverage = {
      partial: input.diffRes.meta.truncated,
      totalBytes: input.diffRes.meta.totalBytes,
      reviewedBytes: input.diffRes.meta.reviewedBytes,
      limitBytes: input.diffRes.meta.limitBytes,
      ...(input.poolBudgets?.limitingModel !== undefined
        ? { limitingModel: input.poolBudgets.limitingModel }
        : {}),
      ...(input.poolBudgets?.limitingContextWindow !== undefined
        ? { limitingContextWindow: input.poolBudgets.limitingContextWindow }
        : {}),
      context: {
        attachedBytes: input.contextRes.contextBytes,
        truncated: input.contextRes.truncated,
        unavailableFiles: input.contextRes.unavailableContextFiles,
      },
      omitted: mergedOmittedEntries,
    };
    const budgetOmittedCount = mergedOmittedEntries.filter((e) => e.reason === "budget").length;
    const partialHeader = reviewCoverage.partial
      ? `## Partial review: ${reviewCoverage.reviewedBytes.toLocaleString("en-US")} of ${reviewCoverage.totalBytes.toLocaleString("en-US")} bytes reviewed (${budgetOmittedCount} file(s) omitted by budget)\n\n`
      : "";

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
      reviewCoverage,
      contextFiles: input.contextRes.contextFiles,
      contextBytes: input.contextRes.contextBytes,
      blockedFiles: input.allBlocked,
      omittedFiles: mergedOmitted,
      unavailableContextFiles: input.contextRes.unavailableContextFiles,
      authorExclusionMatched: analyzeState.authorExclusionMatched,
      consistencyWarnings: analyzeState.consistencyWarnings,
      truncatedWitnesses: analyzeState.truncatedWitnesses,
      ...(budgetState.capabilityWarnings && budgetState.capabilityWarnings.length > 0
        ? { capabilityWarnings: budgetState.capabilityWarnings }
        : {}),
      ...(analyzeState.providerHints && analyzeState.providerHints.length > 0
        ? { hints: analyzeState.providerHints }
        : {}),
      promptInjectionSuspected: analyzeState.promptInjectionSuspected,
      ...(checksSummary ? { checks: checksSummary } : {}),
      configOverrides: policy.configOverrides,
      usage: ledger.usage as Record<string, unknown>,
      ledger,
      adjudication: adjudicationResult,
    };

    const diagnosticsSuffix =
      formatTruncationWarningsSection(analyzeState.truncatedWitnesses) +
      formatProviderHintsSection(analyzeState.providerHints);

    let rendered = "";
    if (policy.format === "json") {
      envelope.rendered =
        partialHeader +
        formatLedger(
          ledger,
          adjudicationResult ? { adjudication: adjudicationResult } : undefined,
        ) +
        diagnosticsSuffix;
      rendered = emitJsonEnvelope(runtime, envelope);
    } else {
      rendered =
        partialHeader +
        formatLedger(ledger, adjudicationResult ? { adjudication: adjudicationResult } : undefined);
      if (gateEnvelope?.blocked) {
        rendered += `\n\n## Verdict gate: BLOCKED (${gateEnvelope.triggeredBy.join(", ")})\n`;
      }
      if (gateEnvelope?.disqualifiedWitnesses && gateEnvelope.disqualifiedWitnesses.length > 0) {
        rendered += `\n\n## Inconsistent Witnesses (excluded from clearing quorum; blocking votes preserved): ${gateEnvelope.disqualifiedWitnesses.join(", ")}\n`;
      }
      rendered += formatTruncationWarningsSection(analyzeState.truncatedWitnesses);
      rendered += formatProviderHintsSection(analyzeState.providerHints);
      if (analyzeState.promptInjectionSuspected.length > 0) {
        rendered += `\n\n## Warning: Prompt injection suspected by witness(es): ${analyzeState.promptInjectionSuspected.join(", ")}\n`;
      }
      if (adjudicationResult) {
        rendered += `\n\n## Adjudication: ${adjudicationResult.verdict.toUpperCase()}\n`;
        rendered += `Verdict Reason: ${adjudicationResult.verdictReason}\n`;
      }
      rendered += formatChecksSection(checksSummary);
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
      ...(analyzeState.truncatedWitnesses.length > 0
        ? { truncatedWitnesses: analyzeState.truncatedWitnesses }
        : {}),
      ...(budgetState.capabilityWarnings && budgetState.capabilityWarnings.length > 0
        ? { capabilityWarnings: budgetState.capabilityWarnings }
        : {}),
      ...(analyzeState.providerHints && analyzeState.providerHints.length > 0
        ? { hints: analyzeState.providerHints }
        : {}),
      usage: ledger.usage as Record<string, unknown>,
      ledger,
    };

    const askDiagnosticsSuffix =
      formatTruncationWarningsSection(analyzeState.truncatedWitnesses) +
      formatProviderHintsSection(analyzeState.providerHints);
    let rendered = "";
    if (policy.format === "json") {
      envelope.rendered = formatLedger(ledger) + askDiagnosticsSuffix;
      rendered = emitJsonEnvelope(runtime, envelope);
    } else {
      rendered = formatLedger(ledger) + askDiagnosticsSuffix;
      runtime.writeOut(rendered + "\n");
    }

    return { exitCode, envelope, output: rendered };
  }

  // mode === "adjudicate"
  const adjRes = adjudicationResult!;
  const { status, exitCode } = computeStatusAndExitCode({
    gating: true,
    answeredCount: ledger.quorum.answered,
    consistentAnsweredCount: analyzeState.consistentAnsweredCount,
    totalWitnesses: ledger.quorum.listed,
    adjudicationVerdict: adjRes.verdict,
    noEpistemicExit: policy.noEpistemicExit,
    truncatedDiff: input.envelopeTruncatedDiff,
    verdictGateBlocked: gateEnvelope?.blocked ?? false,
    checkEnvMissing,
  });

  const envelope: CliEnvelope = {
    protocol: "dissent-cli/1",
    exitCode,
    status,
    gating: true,
    blind: true,
    preset: schemaState.presetMeta,
    gate: gateEnvelope,
    ...(checksSummary ? { checks: checksSummary } : {}),
    ...(policy.configOverrides && policy.configOverrides.length > 0
      ? { configOverrides: policy.configOverrides }
      : {}),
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
      formatLedger(ledger, { adjudication: adjRes }) +
      formatChecksSection(checksSummary);
    runtime.writeOut(rendered + "\n");
  }

  return { exitCode, envelope, output: rendered, adjudication: adjRes };
}
