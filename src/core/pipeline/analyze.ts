import type { Ledger } from "dissent";
import { evaluateVerdictGate } from "../presets.js";
import { checkWitnessConsistency, type ConsistencyWarning } from "../consistency.js";
import { EXIT_CODES } from "../exit-codes.js";
import {
  fail,
  type AnalyzeState,
  type GateEnvelopeResult,
  type PipelineMode,
  type PipelineRuntime,
  type RoutesState,
  type SchemaPresetState,
  type StageResult,
} from "./types.js";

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
