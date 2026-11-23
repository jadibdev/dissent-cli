import { adjudicate, type Adjudication, type Evidence, type Ledger } from "dissent";
import { validateEvidenceAgainstPlan } from "../evidence-loader.js";
import { EXIT_CODES } from "../exit-codes.js";
import {
  fail,
  type AdjudicateStageState,
  type PipelineRuntime,
  type StageResult,
} from "./types.js";

export async function runAdjudicationStage(
  ledger: Ledger<unknown, string>,
  evidenceList: Evidence[],
  escalateOnReview: boolean,
  runtime: PipelineRuntime,
): Promise<StageResult<AdjudicateStageState>> {
  if (evidenceList.length === 0) {
    return {
      ok: true,
      value: { adjudicationResult: undefined, evidenceList },
    };
  }

  const validation = validateEvidenceAgainstPlan(
    evidenceList,
    ledger.plan.fields as Record<string, unknown>,
  );
  if (validation.unbound.length > 0) {
    const reasons = validation.unbound.map((u) => u.reason).join("; ");
    const msg = runtime.deps.stderr
      ? `Error: Unbound evidence pointer(s): ${reasons}\n`
      : validation.unbound.map((u) => `Error in evidence pointer: ${u.reason}\n`).join("");
    return fail(
      runtime,
      msg,
      `Unbound evidence pointers: ${reasons}`,
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "evidence-invalid",
    );
  }

  let adjudicationResult: Adjudication;
  try {
    adjudicationResult = await adjudicate(ledger, validation.valid, {
      escalateOnReview,
    });
  } catch (err) {
    return fail(
      runtime,
      `Adjudication failed: ${err instanceof Error ? err.message : String(err)}\n`,
      "Adjudication failed",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "adjudicate-failed",
    );
  }

  return {
    ok: true,
    value: {
      adjudicationResult,
      evidenceList,
    },
  };
}
