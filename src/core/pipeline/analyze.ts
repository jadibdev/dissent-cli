import type { Ledger } from "dissent";
import { evaluateVerdictGate, type PresetGateRule } from "../presets.js";
import { checkWitnessConsistency, type ConsistencyWarning } from "../consistency.js";
import { EXIT_CODES } from "../exit-codes.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../pricing.js";
import {
  fail,
  type AnalyzeState,
  type GateEnvelopeResult,
  type PipelineMode,
  type PipelineRuntime,
  type RoutesState,
  type SchemaPresetState,
  type StageResult,
  type TruncatedWitnessInfo,
} from "./types.js";

export interface AnalyzeOptions {
  strictAuthorMatch?: boolean | undefined;
  gateQuorum?: "any" | "majority" | "all" | undefined;
  maxOutputTokens?: number | undefined;
}

export function analyze(
  mode: PipelineMode,
  ledger: Ledger<unknown, string>,
  schemaState: SchemaPresetState,
  routesState: RoutesState,
  strictAuthorMatchOrOptions: boolean | AnalyzeOptions | undefined,
  runtime: PipelineRuntime,
): StageResult<AnalyzeState> {
  const analyzeOpts: AnalyzeOptions =
    typeof strictAuthorMatchOrOptions === "boolean"
      ? { strictAuthorMatch: strictAuthorMatchOrOptions }
      : (strictAuthorMatchOrOptions ?? {});
  const strictAuthorMatch = analyzeOpts.strictAuthorMatch;
  const maxOutputTokens = analyzeOpts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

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
  const inconsistentLabels = new Set<string>();
  const promptInjectionSuspected: string[] = [];
  const truncatedWitnesses: TruncatedWitnessInfo[] = [];

  for (const [label, wRecord] of Object.entries(ledger.witnesses)) {
    const recAny = wRecord as unknown as {
      status?: string;
      output?: unknown;
      finishReason?: string;
      error?: { kind?: string; finishReason?: string };
      usage?: { outputTokens?: number; reasoningTokens?: number };
    };

    if (
      (recAny.status === "failed" &&
        (recAny.error?.kind === "truncated" || recAny.error?.finishReason === "length")) ||
      recAny.finishReason === "length"
    ) {
      truncatedWitnesses.push({
        label,
        ...(typeof recAny.usage?.reasoningTokens === "number"
          ? { reasoningTokens: recAny.usage.reasoningTokens }
          : {}),
        ...(typeof recAny.usage?.outputTokens === "number"
          ? { outputTokens: recAny.usage.outputTokens }
          : {}),
        maxOutputTokens,
      });
    }

    if (wRecord.status === "answered" && wRecord.output) {
      const wOutput = wRecord.output as Record<string, unknown>;
      answeredWitnessOutputs.push({ label, output: wOutput });
      if (mode === "review") {
        if (wOutput["promptInjectionSuspected"] === true) {
          promptInjectionSuspected.push(label);
        }
      }
      if (mode === "review" || mode === "adjudicate") {
        const presetId = schemaState.resolvedPreset?.id;
        if (presetId) {
          const warnings = checkWitnessConsistency(presetId, label, wOutput);
          if (warnings.length > 0) {
            consistencyWarnings.push(...warnings);
            inconsistentLabels.add(label);
          }
        }
      }
    }
  }

  const eligibleWitnesses = answeredWitnessOutputs.filter((w) => !inconsistentLabels.has(w.label));
  const disqualifiedWitnesses = Array.from(inconsistentLabels).sort();

  let contextInsufficientCount = 0;
  if (mode === "review") {
    for (const w of eligibleWitnesses) {
      if (w.output["contextSufficient"] === false) {
        contextInsufficientCount++;
      }
    }
  }

  const contextInsufficientQuorum =
    mode === "review" &&
    eligibleWitnesses.length > 0 &&
    contextInsufficientCount >= Math.ceil(eligibleWitnesses.length / 2);

  const unanimousContextInsufficient =
    mode === "review" &&
    eligibleWitnesses.length > 0 &&
    contextInsufficientCount === eligibleWitnesses.length;

  let gateEnvelope: GateEnvelopeResult | null = null;
  if (mode === "review" || mode === "adjudicate") {
    if (schemaState.gateRule) {
      const effectiveRule: PresetGateRule = analyzeOpts.gateQuorum
        ? { ...schemaState.gateRule, quorum: analyzeOpts.gateQuorum }
        : schemaState.gateRule;
      // Monotonic safety: inconsistent witnesses never lose a vote that matches the gate rule.
      // They are only excluded from clearing quorum (via consistentAnsweredCount).
      const evalRes = evaluateVerdictGate(effectiveRule, answeredWitnessOutputs);
      gateEnvelope = {
        rule: effectiveRule,
        ...evalRes,
        ...(disqualifiedWitnesses.length > 0 ? { disqualifiedWitnesses } : {}),
      };
    }
  }

  return {
    ok: true,
    value: {
      answeredWitnessOutputs,
      consistentAnsweredCount: eligibleWitnesses.length,
      disqualifiedWitnesses,
      consistencyWarnings,
      truncatedWitnesses,
      promptInjectionSuspected,
      contextInsufficientQuorum,
      unanimousContextInsufficient,
      authorExclusionMatched,
      gateEnvelope,
    },
  };
}
