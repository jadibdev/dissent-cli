import {
  matchesAuthorModel,
  resolveWitnessRoutes,
  resolveAuthorExclusions,
  type ParsedWitnessRoute,
} from "../models.js";
import { EXIT_CODES } from "../exit-codes.js";
import {
  fail,
  type AdjudicateOptions,
  type AskOptions,
  type PipelineMode,
  type PipelineRuntime,
  type ReviewOptions,
  type RoutesState,
  type StageResult,
} from "./types.js";

export function resolveRoutes(
  mode: PipelineMode,
  options: ReviewOptions | AskOptions | AdjudicateOptions,
  runtime: PipelineRuntime,
): StageResult<RoutesState> {
  if (mode === "adjudicate") {
    return {
      ok: true,
      value: {
        parsedRoutes: [],
        effectiveRoutes: [],
        matchedAuthorRoutes: [],
        excludeAuthor: false,
        authorExclusionMatched: true,
      },
    };
  }

  const opts = options as ReviewOptions | AskOptions;
  const activeEnv = runtime.deps.env ?? runtime.deps.modelResolverDeps?.env ?? process.env;
  const rawWitnessList =
    opts.models ??
    opts.repoConfig?.models ??
    (activeEnv["DISSENT_MODELS"] ? activeEnv["DISSENT_MODELS"].split(",") : []);

  let parsedRoutes: ParsedWitnessRoute[];
  try {
    parsedRoutes = resolveWitnessRoutes(rawWitnessList);
  } catch (err) {
    return fail(
      runtime,
      `Error resolving models: ${err instanceof Error ? err.message : String(err)}\n`,
      "Model error",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "model-resolution-error",
    );
  }

  if (mode === "ask") {
    return {
      ok: true,
      value: {
        parsedRoutes,
        effectiveRoutes: parsedRoutes,
        matchedAuthorRoutes: [],
        excludeAuthor: false,
        authorExclusionMatched: true,
      },
    };
  }

  const rev = options as ReviewOptions;
  const excludeAuthor = rev.authorModel ? (rev.excludeAuthor ?? true) : false;
  const matchedAuthorRoutes =
    excludeAuthor && rev.authorModel ? resolveAuthorExclusions(parsedRoutes, rev.authorModel) : [];
  const effectiveRoutes =
    excludeAuthor && rev.authorModel
      ? parsedRoutes.filter((r) => !matchesAuthorModel(r, rev.authorModel!))
      : parsedRoutes;

  let authorExclusionMatched = true;
  if (excludeAuthor && rev.authorModel) {
    if (matchedAuthorRoutes.length === 0) {
      authorExclusionMatched = false;
      const warnMsg = `Warning: Author model '${rev.authorModel}' did not match any requested witness identifiers (${parsedRoutes.map((r) => r.route).join(", ")}).\n`;
      if (rev.strictAuthorMatch) {
        return fail(
          runtime,
          warnMsg,
          "Strict author match failed",
          EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
          "author-match",
        );
      }
      runtime.writeErr(warnMsg);
    } else if (effectiveRoutes.length < 2) {
      return fail(
        runtime,
        `Error: Author exclusion leaves fewer than 2 witnesses (${effectiveRoutes.length} remaining). Add more models or disable author exclusion.\n`,
        "Insufficient witnesses after author exclusion",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "quorum-precheck",
      );
    }
  }

  return {
    ok: true,
    value: {
      parsedRoutes,
      effectiveRoutes,
      matchedAuthorRoutes,
      excludeAuthor,
      authorExclusionMatched,
    },
  };
}
