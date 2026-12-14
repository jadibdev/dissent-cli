import { preflightSchemaAndPlan, type SchemaPreflightResult } from "../schema-loader.js";
import { getRouteKeyPresence } from "../models.js";
import {
  estimateInputTokensPerWitness,
  evaluateModelCapabilityPreflight,
  fetchGatewayCatalogCached,
  estimateRunCost,
  PRICING_TABLE_DATE,
  type GatewayCatalogEntry,
  type ModelPricingEntry,
} from "../pricing.js";
import { EXIT_CODES } from "../exit-codes.js";
import {
  fail,
  type BudgetState,
  type PipelinePolicy,
  type PipelineRuntime,
  type PromptState,
  type ResolvedInputState,
  type RoutesState,
  type SchemaPresetState,
  type StageResult,
} from "./types.js";

export async function preflightBudget(
  input: ResolvedInputState,
  schemaState: SchemaPresetState,
  routesState: RoutesState,
  promptState: PromptState,
  policy: PipelinePolicy,
  runtime: PipelineRuntime,
  prefetchedMetadata?: {
    livePricing?: Record<string, ModelPricingEntry> | undefined;
    liveCatalog?: Record<string, GatewayCatalogEntry> | undefined;
    metadataAttempted?: boolean | undefined;
  },
): Promise<StageResult<BudgetState>> {
  if (input.kind === "adjudicate") {
    return { ok: true, value: {} };
  }

  let coverage: SchemaPreflightResult | undefined;
  if (schemaState.aiSchema) {
    try {
      coverage = await preflightSchemaAndPlan({
        aiSchema: schemaState.aiSchema,
        compare: schemaState.compare as Parameters<typeof preflightSchemaAndPlan>[0]["compare"],
        strictCoverage: schemaState.strictCoverage,
      });
    } catch (err) {
      return fail(
        runtime,
        `Error preflighting schema coverage: ${err instanceof Error ? err.message : String(err)}\n`,
        "Schema coverage preflight error",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "schema-invalid",
      );
    }

    if (schemaState.strictCoverage && coverage.coverageLow) {
      const detail =
        coverage.unsupportedPaths.length > 0
          ? ` unsupported paths: ${coverage.unsupportedPaths.join(", ")}`
          : ` ratio=${coverage.ratio}`;
      return fail(
        runtime,
        `Error: Schema coverage preflight failed under --strict-coverage (${coverage.unsupported} unsupported field(s);${detail}).\n`,
        "Strict coverage preflight failed",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "strict-coverage",
      );
    }

    if (schemaState.customSchemaInput && coverage.unsupported > 0 && !policy.quiet) {
      runtime.writeErr(
        `[schema] Warning: ${coverage.unsupported} field(s) are not compared by Dissent (${coverage.unsupportedPaths.join(", ") || "unsupported constructs"}).\n`,
      );
    }
  }

  const perWitnessInputTokens = estimateInputTokensPerWitness(
    promptState.prompt,
    promptState.instructions,
    schemaState.normalizedSchemaBytes,
  );
  if (policy.maxInputTokens !== undefined && perWitnessInputTokens > policy.maxInputTokens) {
    return fail(
      runtime,
      `Error: Estimated input tokens per witness (${perWitnessInputTokens}) exceeds --max-input-tokens limit (${policy.maxInputTokens}).\n`,
      "Input token budget exceeded",
      EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
      "budget",
    );
  }

  const activeRoutes =
    routesState.effectiveRoutes.length > 0 ? routesState.effectiveRoutes : routesState.parsedRoutes;
  const routeStrings = activeRoutes.map((r) => `${r.scheme}:${r.route}`);
  let livePricing: Record<string, ModelPricingEntry> | undefined = prefetchedMetadata?.livePricing;
  let liveCatalog: Record<string, GatewayCatalogEntry> | undefined =
    prefetchedMetadata?.liveCatalog;
  let estimate = estimateRunCost({
    routes: routeStrings,
    estimatedInputTokensPerWitness: perWitnessInputTokens,
    maxOutputTokensPerWitness: policy.maxOutputTokens,
    livePricing,
  });

  const needsBestEffortFetch =
    !prefetchedMetadata?.metadataAttempted &&
    !liveCatalog &&
    !livePricing &&
    (Boolean(runtime.deps.fetchGatewayMetadata) ||
      policy.fetchPricing ||
      (!policy.dryRun &&
        policy.maxCost !== undefined &&
        estimate.unknownModels.length > 0 &&
        !runtime.deps.customCorroborate &&
        !runtime.deps.modelResolverDeps?.customLoader));

  if (needsBestEffortFetch) {
    const gwKey =
      (runtime.deps.env ?? process.env)["AI_GATEWAY_API_KEY"] ?? process.env["AI_GATEWAY_API_KEY"];
    if (gwKey || policy.fetchPricing || runtime.deps.fetchGatewayMetadata) {
      try {
        const budgetSignal =
          input.kind === "review" ? input.reviewOpts.signal : input.askOpts.signal;
        const fetched = await fetchGatewayCatalogCached(gwKey, {
          ...(runtime.deps.fetchGatewayMetadata
            ? { fetchMetadata: runtime.deps.fetchGatewayMetadata }
            : {}),
          signal: budgetSignal,
        });
        livePricing = fetched.pricing;
        liveCatalog = fetched.catalog;
        estimate = estimateRunCost({
          routes: routeStrings,
          estimatedInputTokensPerWitness: perWitnessInputTokens,
          maxOutputTokensPerWitness: policy.maxOutputTokens,
          livePricing,
        });
      } catch (err) {
        if (policy.fetchPricing && !policy.quiet) {
          runtime.writeErr(
            `[pricing] Warning: Failed to fetch live gateway pricing/metadata (${err instanceof Error ? err.message : String(err)}); falling back to offline pricing table.\n`,
          );
        }
      }
    }
  }

  const capabilityWarnings = evaluateModelCapabilityPreflight({
    routes: activeRoutes,
    catalog: liveCatalog,
    checkCapabilities: Boolean(liveCatalog) || !policy.dryRun || Boolean(policy.fetchPricing),
    maxOutputTokens: policy.maxOutputTokens,
    maxOutputTokensExplicit: Boolean(policy.maxOutputTokensExplicit),
  });
  if (!policy.quiet) {
    for (const warning of capabilityWarnings) {
      runtime.writeErr(`${warning}\n`);
    }
  }

  if (estimate.pricingStale && estimate.pricingSource !== "gateway" && !policy.quiet) {
    runtime.writeErr(
      `[pricing] Warning: Offline pricing reference table (${PRICING_TABLE_DATE}) is older than 60 days.\n`,
    );
  }

  if (policy.maxCost !== undefined) {
    if (estimate.maxEstimatedUsd === null) {
      return fail(
        runtime,
        `Error: Cannot enforce --max-cost ($${policy.maxCost}): pricing is unknown for model(s): ${estimate.unknownModels.join(", ")}.\n`,
        "Unknown model pricing for cost budget",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "budget",
      );
    }
    if (estimate.maxEstimatedUsd > policy.maxCost) {
      return fail(
        runtime,
        `Error: Worst-case estimated cost ($${estimate.maxEstimatedUsd.toFixed(6)}) exceeds --max-cost limit ($${policy.maxCost}).\n`,
        "Cost budget exceeded",
        EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR,
        "budget",
      );
    }
  }

  if (policy.dryRun) {
    const resolvedPreset = schemaState.resolvedPreset!;
    const keyPresence = getRouteKeyPresence(
      routesState.parsedRoutes,
      runtime.deps.env ?? process.env,
    );
    const mergedOmitted =
      input.kind === "review"
        ? Array.from(
            new Set([...input.diffRes.meta.omittedFiles, ...input.contextRes.omittedFiles]),
          )
        : input.contextRes.omittedFiles;

    const schemaTokens =
      input.poolBudgets?.schemaTokens ?? Math.ceil(schemaState.normalizedSchemaBytes / 3);
    const dryRunOutput =
      input.kind === "review"
        ? {
            dryRun: true,
            routes: routesState.parsedRoutes,
            effectiveRoutes: routesState.effectiveRoutes,
            keyPresence,
            contextFiles: input.contextRes.contextFiles,
            contextBytes: input.contextRes.contextBytes,
            diff: { ...input.diffRes.meta, omittedFiles: mergedOmitted },
            limits: {
              limitingModel: input.poolBudgets?.limitingModel ?? null,
              limitingContextWindow: input.poolBudgets?.limitingContextWindow ?? null,
              fallbackUsed: input.poolBudgets?.fallbackUsed ?? false,
              unknownWindowModels: input.poolBudgets?.unknownWindowModels ?? [],
              instructionsTokens: input.poolBudgets?.instructionsTokens ?? 0,
              schemaTokens,
              maxOutputTokens: policy.maxOutputTokens,
              overheadTokens: input.poolBudgets?.overheadTokens ?? 0,
              inputBudgetBytes: input.poolBudgets?.inputBudgetBytes ?? 0,
              diffLimitBytes: input.effectiveDiffLimitBytes,
              contextLimitBytes: input.effectiveContextLimitBytes,
              diffBytes: input.diffRes.meta.totalBytes,
              diffOverrunBytes: Math.max(
                0,
                input.diffRes.meta.totalBytes - input.diffRes.meta.limitBytes,
              ),
              wouldTruncateDiff: input.diffRes.meta.truncated,
            },
            blockedFiles: input.allBlocked,
            omittedFiles: mergedOmitted,
            unavailableContextFiles: input.contextRes.unavailableContextFiles,
            preset: {
              id: resolvedPreset.id,
              version: resolvedPreset.version,
              ...(resolvedPreset.options ? { options: resolvedPreset.options } : {}),
            },
            gate: schemaState.gateRule,
            coverage,
            estimate,
            strictCoverage: schemaState.strictCoverage,
            maxOutputTokens: policy.maxOutputTokens,
            ...(capabilityWarnings.length > 0 ? { capabilityWarnings } : {}),
            wouldRunChecks: input.resolvedChecks,
            configOverrides: policy.configOverrides,
          }
        : {
            dryRun: true,
            routes: routesState.parsedRoutes,
            effectiveRoutes: routesState.effectiveRoutes,
            keyPresence,
            contextFiles: input.contextRes.contextFiles,
            contextBytes: input.contextRes.contextBytes,
            limits: {
              limitingModel: input.poolBudgets?.limitingModel ?? null,
              limitingContextWindow: input.poolBudgets?.limitingContextWindow ?? null,
              fallbackUsed: input.poolBudgets?.fallbackUsed ?? false,
              unknownWindowModels: input.poolBudgets?.unknownWindowModels ?? [],
              instructionsTokens: input.poolBudgets?.instructionsTokens ?? 0,
              schemaTokens,
              maxOutputTokens: policy.maxOutputTokens,
              overheadTokens: input.poolBudgets?.overheadTokens ?? 0,
              inputBudgetBytes: input.poolBudgets?.inputBudgetBytes ?? 0,
              diffLimitBytes: input.poolBudgets?.diffLimitBytes ?? 0,
              contextLimitBytes: input.effectiveContextLimitBytes,
            },
            blockedFiles: input.contextRes.blockedFiles,
            omittedFiles: mergedOmitted,
            preset: {
              id: resolvedPreset.id,
              version: resolvedPreset.version,
              ...(resolvedPreset.options ? { options: resolvedPreset.options } : {}),
            },
            gate: schemaState.gateRule,
            coverage,
            estimate,
            strictCoverage: schemaState.strictCoverage,
            maxOutputTokens: policy.maxOutputTokens,
            ...(capabilityWarnings.length > 0 ? { capabilityWarnings } : {}),
            wouldRunCmd: input.askOpts.cmd ?? null,
            configOverrides: policy.configOverrides,
          };
    const rendered = JSON.stringify(dryRunOutput, null, 2);
    runtime.writeOut(rendered + "\n");
    return {
      ok: true,
      value: {
        coverage,
        estimate,
        livePricing,
        liveCatalog,
        ...(capabilityWarnings.length > 0 ? { capabilityWarnings } : {}),
        shortCircuit: { exitCode: EXIT_CODES.CLEAN, output: rendered },
      },
    };
  }

  return {
    ok: true,
    value: {
      coverage,
      estimate,
      livePricing,
      liveCatalog,
      ...(capabilityWarnings.length > 0 ? { capabilityWarnings } : {}),
    },
  };
}
