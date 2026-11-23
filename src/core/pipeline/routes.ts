import {
  resolveWitnessRoutes,
  resolveAuthorExclusions,
  type ParsedWitnessRoute,
} from "../models.js";
import { EXIT_CODES } from "../exit-codes.js";
import {
  fail,
  type PipelineRuntime,
  type ResolvedInputState,
  type RoutesState,
  type StageResult,
} from "./types.js";

export function resolveRoutes(
  input: ResolvedInputState,
  runtime: PipelineRuntime,
): StageResult<RoutesState> {
  if (input.kind === "adjudicate") {
    return {
      ok: true,
      value: {
        parsedRoutes: [],
        matchedAuthorRoutes: [],
        excludeAuthor: false,
        authorExclusionMatched: true,
      },
    };
  }

  const opts = input.kind === "review" ? input.reviewOpts : input.askOpts;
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

  if (input.kind === "ask") {
    return {
      ok: true,
      value: {
        parsedRoutes,
        matchedAuthorRoutes: [],
        excludeAuthor: false,
        authorExclusionMatched: true,
      },
    };
  }

  const rev = input.reviewOpts;
  const excludeAuthor = rev.authorModel ? (rev.excludeAuthor ?? true) : false;
  const matchedAuthorRoutes =
    excludeAuthor && rev.authorModel ? resolveAuthorExclusions(parsedRoutes, rev.authorModel) : [];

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
    } else if (parsedRoutes.length - matchedAuthorRoutes.length < 2) {
      return fail(
        runtime,
        `Error: Author exclusion leaves fewer than 2 witnesses (${parsedRoutes.length - matchedAuthorRoutes.length} remaining). Add more models or disable author exclusion.\n`,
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
      matchedAuthorRoutes,
      excludeAuthor,
      authorExclusionMatched,
    },
  };
}
