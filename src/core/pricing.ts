import { createGateway } from "@ai-sdk/gateway";

export type GatewayMetadataResult = Awaited<
  ReturnType<ReturnType<typeof createGateway>["getAvailableModels"]>
>;

export const PRICING_TABLE_DATE = "2026-12-06";
export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
export const FALLBACK_MAX_DIFF_BYTES = 120_000;
export const FALLBACK_MAX_CONTEXT_BYTES = 120_000;
export const SOFT_SINGLE_PROMPT_CAP_BYTES = 300_000;
const STALE_DAYS = 60;
const MS_PER_DAY = 86_400_000;

export const GATEWAY_MODELS_ENDPOINT = "https://ai-gateway.vercel.sh/v1/models";
export const GATEWAY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface PricingTier {
  costPerMillionUsd: number;
  min?: number | undefined;
  max?: number | undefined;
}

export interface ModelPricingEntry {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  contextWindowTokens?: number | undefined;
  tags?: string[] | undefined;
  inputTiers?: PricingTier[] | undefined;
  outputTiers?: PricingTier[] | undefined;
}

export interface GatewayCatalogEntry {
  id: string;
  inputPerMillionUsd?: number | undefined;
  outputPerMillionUsd?: number | undefined;
  contextWindowTokens?: number | undefined;
  tags?: string[] | undefined;
  inputTiers?: PricingTier[] | undefined;
  outputTiers?: PricingTier[] | undefined;
}

export interface RawGatewayPricingTier {
  cost?: string | number | undefined;
  min?: number | undefined;
  max?: number | undefined;
}

export interface RawGatewayModelItem {
  id: string;
  pricing?: {
    input?: string | number | undefined;
    output?: string | number | undefined;
    inputTokens?: string | number | undefined;
    outputTokens?: string | number | undefined;
    input_tiers?: RawGatewayPricingTier[] | undefined;
    output_tiers?: RawGatewayPricingTier[] | undefined;
    inputTiers?: RawGatewayPricingTier[] | undefined;
    outputTiers?: RawGatewayPricingTier[] | undefined;
  } | null;
  contextWindow?: number | string | undefined;
  context_window?: number | string | undefined;
  tags?: unknown;
}

export type RawGatewayMetadataResponse =
  | GatewayMetadataResult
  | { models?: RawGatewayModelItem[]; data?: RawGatewayModelItem[] };

/**
 * Offline conservative reference pricing (USD per 1M tokens) and context window sizes
 * stamped with PRICING_TABLE_DATE.
 * Used for zero-network --dry-run estimation, dynamic pool limits, and fallback when
 * gateway metadata is unavailable.
 */
export const OFFLINE_MODEL_PRICING: Record<
  string,
  ModelPricingEntry & { contextWindowTokens: number }
> = {
  "openai/gpt-4o-mini": {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    contextWindowTokens: 128_000,
  },
  "openai/gpt-4o": {
    inputPerMillionUsd: 2.5,
    outputPerMillionUsd: 10.0,
    contextWindowTokens: 128_000,
  },
  "openai/gpt-4.1-mini": {
    inputPerMillionUsd: 0.4,
    outputPerMillionUsd: 1.6,
    contextWindowTokens: 1_047_576,
  },
  "openai/gpt-4.1": {
    inputPerMillionUsd: 2.0,
    outputPerMillionUsd: 8.0,
    contextWindowTokens: 1_047_576,
  },
  "openai/o3-mini": {
    inputPerMillionUsd: 1.1,
    outputPerMillionUsd: 4.4,
    contextWindowTokens: 200_000,
  },
  "google/gemini-2.5-flash": {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    contextWindowTokens: 1_048_576,
  },
  "google/gemini-2.5-pro": {
    inputPerMillionUsd: 1.25,
    outputPerMillionUsd: 10.0,
    contextWindowTokens: 1_048_576,
  },
  "zai/glm-4.7-flash": {
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.4,
    contextWindowTokens: 128_000,
  },
  "anthropic/claude-haiku-4.5": {
    inputPerMillionUsd: 1.0,
    outputPerMillionUsd: 5.0,
    contextWindowTokens: 200_000,
  },
  "anthropic/claude-3-5-haiku-20241022": {
    inputPerMillionUsd: 0.8,
    outputPerMillionUsd: 4.0,
    contextWindowTokens: 200_000,
  },
  "anthropic/claude-sonnet-4.5": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    contextWindowTokens: 200_000,
  },
  "anthropic/claude-sonnet-4-5": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    contextWindowTokens: 200_000,
  },
  "anthropic/claude-3-5-sonnet-20241022": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    contextWindowTokens: 200_000,
  },
  "anthropic/claude-opus-4.5": {
    inputPerMillionUsd: 15.0,
    outputPerMillionUsd: 75.0,
    contextWindowTokens: 200_000,
  },
  "deepseek/deepseek-chat": {
    inputPerMillionUsd: 0.27,
    outputPerMillionUsd: 1.1,
    contextWindowTokens: 128_000,
  },
  "deepseek/deepseek-reasoner": {
    inputPerMillionUsd: 0.55,
    outputPerMillionUsd: 2.19,
    contextWindowTokens: 128_000,
  },
  "xai/grok-3-mini": {
    inputPerMillionUsd: 0.3,
    outputPerMillionUsd: 0.5,
    contextWindowTokens: 131_072,
  },
  "alibaba/qwen3-coder-next": {
    inputPerMillionUsd: 0.5,
    outputPerMillionUsd: 1.2,
    contextWindowTokens: 262_144,
  },
  "qwen/qwen-2.5-coder-32b-instruct": {
    inputPerMillionUsd: 0.2,
    outputPerMillionUsd: 0.4,
    contextWindowTokens: 128_000,
  },
};

let cachedGatewayPricing: Record<string, ModelPricingEntry> | null = null;
let cachedGatewayCatalog: Record<string, GatewayCatalogEntry> | null = null;
let cachedGatewayFetchedAtMs = 0;

export function clearGatewayPricingCache(): void {
  cachedGatewayPricing = null;
  cachedGatewayCatalog = null;
  cachedGatewayFetchedAtMs = 0;
}

export function isPricingTableStale(now: Date = new Date(), maxAgeDays = STALE_DAYS): boolean {
  const stampedMs = Date.parse(`${PRICING_TABLE_DATE}T00:00:00Z`);
  if (!Number.isFinite(stampedMs)) return true;
  return now.getTime() - stampedMs > maxAgeDays * MS_PER_DAY;
}

export function estimateInputTokensPerWitness(
  prompt: string,
  instructions?: string,
  normalizedSchemaBytes = 0,
): number {
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  const instrBytes = instructions ? Buffer.byteLength(instructions, "utf8") : 0;
  const schemaBytes =
    Number.isFinite(normalizedSchemaBytes) && normalizedSchemaBytes > 0 ? normalizedSchemaBytes : 0;
  // Deliberately conservative budget guard: code diffs and JSON tokenize closer to
  // ~3 bytes/token than English prose's ~4 bytes/token, so dividing by 3 errs high
  // to prevent --max-input-tokens and --max-cost from under-estimating payloads.
  return Math.ceil((promptBytes + instrBytes + schemaBytes) / 3);
}

function normalizeModelLookupKey(route: string): string {
  return route
    .trim()
    .toLowerCase()
    .replace(/^(direct|gateway):/, "");
}

function formatDisplayRoute(route: string): string {
  const trimmed = route.trim();
  return trimmed.startsWith("gateway:") ? trimmed.slice("gateway:".length) : trimmed;
}

export function lookupModelContextWindow(
  route: string,
  livePricing?: Record<string, ModelPricingEntry | GatewayCatalogEntry>,
): number | undefined {
  const key = normalizeModelLookupKey(route);
  const liveCtx = livePricing?.[key]?.contextWindowTokens;
  if (typeof liveCtx === "number" && Number.isFinite(liveCtx) && liveCtx > 0) {
    return liveCtx;
  }
  const offlineCtx = OFFLINE_MODEL_PRICING[key]?.contextWindowTokens;
  if (typeof offlineCtx === "number" && Number.isFinite(offlineCtx) && offlineCtx > 0) {
    return offlineCtx;
  }
  return undefined;
}

export function formatContextWindowTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M tokens`;
  }
  return `${Math.round(tokens / 1000)}k tokens`;
}

export interface PoolBudgets {
  limitingModel?: string | undefined;
  limitingContextWindow?: number | undefined;
  fallbackUsed: boolean;
  unknownWindowModels: string[];
  instructionsTokens: number;
  schemaTokens: number;
  maxOutputTokens: number;
  overheadTokens: number;
  inputBudgetBytes: number;
  diffLimitBytes: number;
  warnings: string[];
}

export function computePoolBudgets(params: {
  routes: Array<string | { scheme: "gateway" | "direct"; route: string }>;
  instructionsBytes: number;
  normalizedSchemaBytes: number;
  maxOutputTokens: number;
  livePricing?: Record<string, ModelPricingEntry | GatewayCatalogEntry> | undefined;
}): PoolBudgets {
  const instructionsTokens = Math.ceil(Math.max(0, params.instructionsBytes) / 3);
  const schemaTokens = Math.ceil(Math.max(0, params.normalizedSchemaBytes) / 3);
  const maxOutputTokens = Math.max(0, params.maxOutputTokens);

  const normalizedRoutes = params.routes.map((r) =>
    typeof r === "string" ? r.trim() : `${r.scheme}:${r.route}`,
  );

  const unknownWindowModels: string[] = [];
  let minWindow: number | undefined;
  let limitingModel: string | undefined;

  for (const rawRoute of normalizedRoutes) {
    const display = formatDisplayRoute(rawRoute);
    const windowTokens = lookupModelContextWindow(rawRoute, params.livePricing);
    if (windowTokens === undefined) {
      unknownWindowModels.push(display);
      continue;
    }
    if (minWindow === undefined || windowTokens < minWindow) {
      minWindow = windowTokens;
      limitingModel = display;
    }
  }

  if (normalizedRoutes.length === 0 || unknownWindowModels.length > 0 || minWindow === undefined) {
    const warnings = unknownWindowModels.map(
      (m) => `unknown context window for ${m}; using 120 KB fallback`,
    );
    return {
      limitingModel: unknownWindowModels[0],
      limitingContextWindow: undefined,
      fallbackUsed: true,
      unknownWindowModels,
      instructionsTokens,
      schemaTokens,
      maxOutputTokens,
      overheadTokens: instructionsTokens + schemaTokens + maxOutputTokens + 1024,
      inputBudgetBytes: FALLBACK_MAX_DIFF_BYTES + FALLBACK_MAX_CONTEXT_BYTES,
      diffLimitBytes: FALLBACK_MAX_DIFF_BYTES,
      warnings,
    };
  }

  const safetyTokens = Math.max(1024, Math.ceil(0.1 * minWindow));
  const overheadTokens = instructionsTokens + schemaTokens + maxOutputTokens + safetyTokens;
  const inputBudgetBytes = Math.max(0, minWindow - overheadTokens) * 3;
  const diffLimitBytes = Math.min(inputBudgetBytes, SOFT_SINGLE_PROMPT_CAP_BYTES);

  return {
    limitingModel,
    limitingContextWindow: minWindow,
    fallbackUsed: false,
    unknownWindowModels: [],
    instructionsTokens,
    schemaTokens,
    maxOutputTokens,
    overheadTokens,
    inputBudgetBytes,
    diffLimitBytes,
    warnings: [],
  };
}

export function computeContextLimitBytes(
  poolBudgets: PoolBudgets,
  actualReviewedDiffBytes: number,
): number {
  if (poolBudgets.fallbackUsed) {
    return FALLBACK_MAX_CONTEXT_BYTES;
  }
  return Math.max(0, poolBudgets.inputBudgetBytes - Math.max(0, actualReviewedDiffBytes));
}

export function lookupModelPricing(
  route: string,
  livePricing?: Record<string, ModelPricingEntry>,
): { entry: ModelPricingEntry; source: "gateway" | "offline" } | undefined {
  const key = normalizeModelLookupKey(route);
  if (livePricing && livePricing[key]) {
    return { entry: livePricing[key]!, source: "gateway" };
  }
  if (OFFLINE_MODEL_PRICING[key]) {
    return { entry: OFFLINE_MODEL_PRICING[key]!, source: "offline" };
  }
  return undefined;
}

function extractRawGatewayModels(meta: RawGatewayMetadataResponse): RawGatewayModelItem[] {
  if ("data" in meta && Array.isArray(meta.data)) {
    return meta.data;
  }
  if ("models" in meta && Array.isArray(meta.models)) {
    return meta.models as RawGatewayModelItem[];
  }
  return [];
}

function parsePricingTiers(
  rawTiers: RawGatewayPricingTier[] | undefined,
): PricingTier[] | undefined {
  if (!Array.isArray(rawTiers) || rawTiers.length === 0) return undefined;
  const parsed: PricingTier[] = [];
  for (const t of rawTiers) {
    if (!t || typeof t !== "object") continue;
    const costPerToken = t.cost !== undefined ? Number(t.cost) : Number.NaN;
    if (!Number.isFinite(costPerToken) || costPerToken < 0) continue;
    parsed.push({
      costPerMillionUsd: Number((costPerToken * 1_000_000).toFixed(6)),
      ...(typeof t.min === "number" && Number.isFinite(t.min) ? { min: t.min } : {}),
      ...(typeof t.max === "number" && Number.isFinite(t.max) ? { max: t.max } : {}),
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function maxTierRate(basePerMillionUsd: number, tiers?: PricingTier[]): number {
  if (!tiers || tiers.length === 0) return basePerMillionUsd;
  let max = basePerMillionUsd;
  for (const t of tiers) {
    if (t.costPerMillionUsd > max) max = t.costPerMillionUsd;
  }
  return max;
}

function resolveRateForTokenCount(
  worstCaseRatePerMillionUsd: number,
  tiers: PricingTier[] | undefined,
  promptTokens: number,
): number {
  if (!tiers || tiers.length === 0) return worstCaseRatePerMillionUsd;
  const matching = tiers.filter(
    (t) =>
      (t.min === undefined || promptTokens >= t.min) &&
      (t.max === undefined || promptTokens < t.max),
  );
  if (matching.length === 0) {
    return worstCaseRatePerMillionUsd;
  }
  return matching.reduce((best, cur) => Math.max(best, cur.costPerMillionUsd), 0);
}

/**
 * Fetches and caches Vercel AI Gateway model metadata (pricing, context windows, capability tags).
 * Uses the public unauthenticated `/v1/models` catalog endpoint first ($0.00 spend, preserves `tags`
 * and `context_window`), falling back to `provider.getAvailableModels()` when an API key is present.
 * Applies a 24h cache TTL by default and prices tiered models at their highest tier for worst-case caps.
 */
export async function fetchGatewayCatalogCached(
  gatewayApiKey?: string,
  deps?: {
    fetchMetadata?: () => Promise<RawGatewayMetadataResponse>;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal | undefined;
    nowMs?: number | undefined;
    ttlMs?: number | undefined;
  },
): Promise<{
  pricing: Record<string, ModelPricingEntry>;
  catalog: Record<string, GatewayCatalogEntry>;
}> {
  const nowMs = deps?.nowMs ?? Date.now();
  const ttlMs = deps?.ttlMs ?? GATEWAY_CACHE_TTL_MS;
  if (cachedGatewayPricing && cachedGatewayCatalog && nowMs - cachedGatewayFetchedAtMs < ttlMs) {
    return { pricing: cachedGatewayPricing, catalog: cachedGatewayCatalog };
  }

  let meta: RawGatewayMetadataResponse;
  if (deps?.fetchMetadata) {
    meta = await deps.fetchMetadata();
  } else {
    const fetchFn = deps?.fetchImpl ?? fetch;
    const timeoutSignal = AbortSignal.timeout(10_000);
    const requestSignal = deps?.signal
      ? AbortSignal.any([deps.signal, timeoutSignal])
      : timeoutSignal;
    let loaded: RawGatewayMetadataResponse | undefined;
    try {
      const resp = await fetchFn(GATEWAY_MODELS_ENDPOINT, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: requestSignal,
      });
      if (resp.ok) {
        loaded = (await resp.json()) as RawGatewayMetadataResponse;
      }
    } catch (err) {
      if (deps?.signal?.aborted) {
        throw err;
      }
      // Fallback below when gatewayApiKey is available
    }
    if (!loaded) {
      if (deps?.signal?.aborted) {
        throw deps.signal.reason ?? new Error("Aborted");
      }
      if (!gatewayApiKey) {
        throw new Error(`Failed to fetch gateway model metadata from ${GATEWAY_MODELS_ENDPOINT}.`);
      }
      const provider = createGateway({ apiKey: gatewayApiKey });
      loaded = await provider.getAvailableModels();
    }
    meta = loaded;
  }

  const pricingMap: Record<string, ModelPricingEntry> = {};
  const catalogMap: Record<string, GatewayCatalogEntry> = {};

  for (const model of extractRawGatewayModels(meta)) {
    if (!model || typeof model.id !== "string" || !model.id.trim()) continue;
    const key = normalizeModelLookupKey(model.id);

    const rawContextWindow = Number(model.contextWindow ?? model.context_window);
    const contextWindowTokens =
      Number.isFinite(rawContextWindow) && rawContextWindow > 0 ? rawContextWindow : undefined;

    const tags = Array.isArray(model.tags)
      ? model.tags.filter((t): t is string => typeof t === "string")
      : undefined;

    let inputPerMillionUsd: number | undefined;
    let outputPerMillionUsd: number | undefined;
    let inputTiers: PricingTier[] | undefined;
    let outputTiers: PricingTier[] | undefined;
    if (model.pricing) {
      inputTiers = parsePricingTiers(model.pricing.input_tiers ?? model.pricing.inputTiers);
      outputTiers = parsePricingTiers(model.pricing.output_tiers ?? model.pricing.outputTiers);
      const rawIn = model.pricing.input ?? model.pricing.inputTokens;
      const rawOut = model.pricing.output ?? model.pricing.outputTokens;
      const baseInPerToken = rawIn !== undefined ? Number(rawIn) : Number.NaN;
      const baseOutPerToken = rawOut !== undefined ? Number(rawOut) : Number.NaN;
      const baseInPerMillion = Number.isFinite(baseInPerToken)
        ? Number((baseInPerToken * 1_000_000).toFixed(6))
        : inputTiers?.[0]?.costPerMillionUsd;
      const baseOutPerMillion = Number.isFinite(baseOutPerToken)
        ? Number((baseOutPerToken * 1_000_000).toFixed(6))
        : outputTiers?.[0]?.costPerMillionUsd;

      if (
        baseInPerMillion !== undefined &&
        Number.isFinite(baseInPerMillion) &&
        baseOutPerMillion !== undefined &&
        Number.isFinite(baseOutPerMillion)
      ) {
        // Conservative worst-case ceiling across all tiers so --max-cost never undercounts
        inputPerMillionUsd = maxTierRate(baseInPerMillion, inputTiers);
        outputPerMillionUsd = maxTierRate(baseOutPerMillion, outputTiers);
        pricingMap[key] = {
          inputPerMillionUsd,
          outputPerMillionUsd,
          ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(inputTiers !== undefined ? { inputTiers } : {}),
          ...(outputTiers !== undefined ? { outputTiers } : {}),
        };
      }
    }

    catalogMap[key] = {
      id: model.id,
      ...(inputPerMillionUsd !== undefined ? { inputPerMillionUsd } : {}),
      ...(outputPerMillionUsd !== undefined ? { outputPerMillionUsd } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(inputTiers !== undefined ? { inputTiers } : {}),
      ...(outputTiers !== undefined ? { outputTiers } : {}),
    };
  }

  cachedGatewayPricing = pricingMap;
  cachedGatewayCatalog = catalogMap;
  cachedGatewayFetchedAtMs = nowMs;
  return { pricing: pricingMap, catalog: catalogMap };
}

export async function fetchGatewayPricingCached(
  gatewayApiKey?: string,
  deps?: {
    fetchMetadata?: () => Promise<RawGatewayMetadataResponse>;
    fetchImpl?: typeof fetch;
    nowMs?: number | undefined;
    ttlMs?: number | undefined;
  },
): Promise<Record<string, ModelPricingEntry>> {
  const { pricing } = await fetchGatewayCatalogCached(gatewayApiKey, deps);
  return pricing;
}

/**
 * Returns true if the route is tagged `"reasoning"` in gateway metadata or matches known
 * reasoning/thinking model families (so lowering `--max-output-tokens` below 8192 warns early).
 */
export function isReasoningModel(
  route: string,
  catalog?: Record<string, GatewayCatalogEntry>,
): boolean {
  const key = normalizeModelLookupKey(route);
  const entry = catalog?.[key];
  if (entry?.tags?.includes("reasoning")) {
    return true;
  }
  const modelPart = key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;
  return (
    /^o[134](-|$)/.test(modelPart) ||
    /(?:^|[-_])(r1|reasoner|reasoning|thinking)(?:$|[-_])/.test(modelPart) ||
    /^gemini-(?:2\.5|3|4)/.test(modelPart)
  );
}

/**
 * Evaluates model capability metadata and reasoning output-budget risks as non-fatal warnings.
 * Missing `structured-output` tags and `direct:` routes never hard-fail pre-flight.
 */
export function evaluateModelCapabilityPreflight(params: {
  routes: Array<{ scheme: "gateway" | "direct"; route: string; provider: string; modelId: string }>;
  catalog?: Record<string, GatewayCatalogEntry> | undefined;
  checkCapabilities: boolean;
  maxOutputTokens: number;
  maxOutputTokensExplicit: boolean;
}): string[] {
  const warnings: string[] = [];

  if (params.checkCapabilities) {
    for (const r of params.routes) {
      if (r.scheme === "direct") {
        warnings.push(
          `[preflight] Warning: capability metadata unknown for direct route '${r.provider}/${r.modelId}' (no gateway tags); proceeding without structured-output guarantees.`,
        );
        continue;
      }
      if (!params.catalog) continue;
      const entry = params.catalog[normalizeModelLookupKey(r.route)];
      if (!entry || entry.tags === undefined) {
        warnings.push(
          `[preflight] Warning: gateway capability metadata unavailable for '${r.route}'; proceeding without structured-output guarantees.`,
        );
      } else if (!entry.tags.includes("structured-output")) {
        warnings.push(
          `[preflight] Warning: gateway metadata for '${r.route}' lacks 'structured-output' tag; schema adherence may vary.`,
        );
      }
    }
  }

  if (params.maxOutputTokensExplicit && params.maxOutputTokens < DEFAULT_MAX_OUTPUT_TOKENS) {
    const reasoningRoutes = params.routes
      .filter((r) => isReasoningModel(r.route, params.catalog))
      .map((r) => formatDisplayRoute(`${r.scheme}:${r.route}`));
    if (reasoningRoutes.length > 0) {
      warnings.push(
        `[limits] Warning: --max-output-tokens (${params.maxOutputTokens}) is below ${DEFAULT_MAX_OUTPUT_TOKENS} for reasoning model(s): ${reasoningRoutes.join(", ")}. Reasoning tokens share this budget and may truncate JSON output (finishReason: length).`,
      );
    }
  }

  return warnings;
}

export interface CostEstimate {
  pricedAt: string;
  pricingStale: boolean;
  perWitnessInputTokens: number;
  totalEstimatedInputTokens: number;
  maxOutputTokensPerWitness: number;
  maxEstimatedUsd: number | null;
  unknownModels: string[];
  pricingSource: "offline" | "gateway" | "partial" | "none";
}

export function estimateRunCost(params: {
  routes: string[];
  estimatedInputTokensPerWitness: number;
  maxOutputTokensPerWitness: number;
  livePricing?: Record<string, ModelPricingEntry> | undefined;
  now?: Date | undefined;
}): CostEstimate {
  const unknownModels: string[] = [];
  let sumUsd = 0;
  let gatewayCount = 0;
  let offlineCount = 0;

  for (const route of params.routes) {
    const found = lookupModelPricing(route, params.livePricing);
    if (!found) {
      unknownModels.push(route);
      continue;
    }
    if (found.source === "gateway") gatewayCount++;
    else offlineCount++;

    const inCost =
      (params.estimatedInputTokensPerWitness / 1_000_000) * found.entry.inputPerMillionUsd;
    const outCost =
      (params.maxOutputTokensPerWitness / 1_000_000) * found.entry.outputPerMillionUsd;
    sumUsd += inCost + outCost;
  }

  let pricingSource: CostEstimate["pricingSource"] = "none";
  if (unknownModels.length === 0 && params.routes.length > 0) {
    if (gatewayCount > 0 && offlineCount === 0) pricingSource = "gateway";
    else if (offlineCount > 0 && gatewayCount === 0) pricingSource = "offline";
    else pricingSource = "partial";
  } else if (gatewayCount > 0 || offlineCount > 0) {
    pricingSource = "partial";
  }

  return {
    pricedAt: PRICING_TABLE_DATE,
    pricingStale: isPricingTableStale(params.now),
    perWitnessInputTokens: params.estimatedInputTokensPerWitness,
    totalEstimatedInputTokens: params.estimatedInputTokensPerWitness * params.routes.length,
    maxOutputTokensPerWitness: params.maxOutputTokensPerWitness,
    maxEstimatedUsd: unknownModels.length === 0 ? Number(sumUsd.toFixed(6)) : null,
    unknownModels,
    pricingSource,
  };
}

export function computeActualCost(
  perWitnessUsage: Record<
    string,
    { inputTokens: number | null; outputTokens: number | null } | null
  >,
  labelToRoute: Record<string, string>,
  livePricing?: Record<string, ModelPricingEntry>,
): number | null {
  let totalUsd = 0;
  let hasAnyUsage = false;

  for (const [label, usage] of Object.entries(perWitnessUsage)) {
    if (!usage) continue;
    if (usage.inputTokens === null || usage.outputTokens === null) {
      return null;
    }
    const route = labelToRoute[label] ?? label;
    const found = lookupModelPricing(route, livePricing);
    if (!found) {
      return null;
    }
    hasAnyUsage = true;
    const inRate = resolveRateForTokenCount(
      found.entry.inputPerMillionUsd,
      found.entry.inputTiers,
      usage.inputTokens,
    );
    const outRate = resolveRateForTokenCount(
      found.entry.outputPerMillionUsd,
      found.entry.outputTiers,
      usage.inputTokens,
    );
    totalUsd +=
      (usage.inputTokens / 1_000_000) * inRate + (usage.outputTokens / 1_000_000) * outRate;
  }

  return hasAnyUsage ? Number(totalUsd.toFixed(6)) : null;
}
