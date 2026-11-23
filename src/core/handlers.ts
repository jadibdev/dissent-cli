import type { Adjudication } from "dissent";
import type { ExitCode } from "./exit-codes.js";
import {
  runPipeline,
  type AdjudicateOptions,
  type AskOptions,
  type CliEnvelope,
  type CommonHandlerDeps,
  type GateEnvelopeResult,
  type ReviewOptions,
} from "./run-pipeline.js";

export type {
  AdjudicateOptions,
  AskOptions,
  CliEnvelope,
  CommonHandlerDeps,
  GateEnvelopeResult,
  ReviewOptions,
};

export async function handleReview(
  options: ReviewOptions,
  deps: CommonHandlerDeps = {},
): Promise<{ exitCode: ExitCode; envelope?: CliEnvelope | undefined; output: string }> {
  return runPipeline("review", options, deps);
}

export async function handleAsk(
  options: AskOptions,
  deps: CommonHandlerDeps = {},
): Promise<{ exitCode: ExitCode; envelope?: CliEnvelope | undefined; output: string }> {
  return runPipeline("ask", options, deps);
}

export async function handleAdjudicate(
  options: AdjudicateOptions,
  deps: CommonHandlerDeps = {},
): Promise<{
  exitCode: ExitCode;
  envelope?: CliEnvelope | undefined;
  output: string;
  adjudication?: Adjudication | undefined;
}> {
  return runPipeline("adjudicate", options, deps);
}
